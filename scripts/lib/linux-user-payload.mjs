// Called only by the trusted Root preparer under its original exclusive lease.
// Publishes code only: no personal registration, data, lifecycle or policy changes.
import { promises as fs, constants, lstatSync } from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { verifyCoreRelease } from './core-release.mjs'
import { ensureRootReadonlyDirectory, verifyRootReadonlyFile, verifyRootReadonlyTree } from './root-readonly-payload.mjs'
import location from './cli-location.cjs'

const fail = () => { throw Object.assign(new Error('个人执行组件发布无法核验。请保留原安装及准备材料，检查管理员写权、完整匹配安装包和已有发布状态后重试。'),
  { code: 'CRABOT_USER_PAYLOAD_UNVERIFIED' }) }
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
async function present(file) { try { return await fs.lstat(file) } catch (error) { if (error.code === 'ENOENT') return null; throw error } }

export async function publishLinuxUserExecutionPayload({ sourceRoot, installRoot, assertOwner }) {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0 || typeof assertOwner !== 'function') fail()
  let original
  const assertCurrent = () => {
    assertOwner()
    if (original) {
      const current = lstatSync(installRoot)
      if (!current.isDirectory() || current.dev !== original.dev || current.ino !== original.ino
        || current.uid !== original.uid || current.mode !== original.mode) fail()
    }
  }
  const owned = async action => { assertCurrent(); const value = await action(); assertCurrent(); return value }
  sourceRoot = await owned(() => fs.realpath(sourceRoot))
  if (typeof installRoot !== 'string' || installRoot !== path.resolve(installRoot)) fail()
  const relative = path.relative(sourceRoot, installRoot)
  if (!relative || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) fail()
  const release = await owned(() => verifyCoreRelease(sourceRoot))
  const indexBytes = await owned(() => fs.readFile(path.join(sourceRoot, 'core-files.json')))
  if (hash(indexBytes) !== release.inventory_sha256) fail()
  const launcher = JSON.parse(indexBytes).files['bin/crabot']
  if (launcher?.type !== 'file' || launcher.mode !== 0o755) fail()
  await owned(() => ensureRootReadonlyDirectory(installRoot, assertCurrent))
  if (await owned(() => fs.realpath(installRoot)) !== installRoot) fail()
  original = lstatSync(installRoot)
  // These finite names belong to this Root-only code publisher, never a user's data root.
  const allowed = new Set(['bin', 'releases', 'cli-installation.json', 'current-core'])
  if ((await owned(() => fs.readdir(installRoot))).some(name => !allowed.has(name))) fail()
  const metadata = path.join(installRoot, 'cli-installation.json'), selector = path.join(installRoot, 'current-core')
  const expected = { schema_version: 1, scope: 'user', launcher_sha256: launcher.sha256 }
  const previous = await owned(() => present(metadata))
  if (previous) {
    await owned(() => verifyRootReadonlyFile(metadata))
    const record = location.readCliMetadata(installRoot)
    if (record.scope !== expected.scope || record.launcher_sha256 !== expected.launcher_sha256) fail()
    if (await owned(() => present(selector))) await owned(() => verifyRootReadonlyFile(selector))
    const selected = location.readCliSelection(installRoot)
    if (selected !== null && selected !== release.inventory_sha256) fail()
  } else if ((await owned(() => fs.readdir(installRoot))).length) fail()
  const bin = path.join(installRoot, 'bin'), releases = path.join(installRoot, 'releases')
  const target = path.join(releases, release.inventory_sha256), pending = path.join(installRoot, '.preparing-core')
  let staged = false
  const withFile = async (file, flags, action) => {
    assertCurrent()
    const fd = await fs.open(file, flags, 0o644)
    try { assertCurrent(); return await action(fd) } finally { await fd.close() }
  }
  const syncDirectory = directory => withFile(directory, 'r', fd => owned(() => fd.sync()))
  const publish = async (file, bytes) => {
    const temporary = file + '.tmp'
    await withFile(temporary, 'wx', async fd => {
      await owned(() => fd.chmod(0o644)); await owned(() => fd.writeFile(bytes)); await owned(() => fd.sync())
    })
    await owned(() => fs.link(temporary, file))
    await syncDirectory(installRoot)
    await owned(() => fs.unlink(temporary))
    await syncDirectory(installRoot)
  }
  try {
    if (!previous) await publish(metadata, JSON.stringify(expected) + '\n')
    await owned(() => ensureRootReadonlyDirectory(bin, assertCurrent))
    await owned(() => ensureRootReadonlyDirectory(releases, assertCurrent))
    if ((await owned(() => fs.readdir(bin))).some(name => name !== 'crabot')
      || (await owned(() => fs.readdir(releases))).some(name => name !== release.inventory_sha256)) fail()
    if (!await owned(() => present(target))) {
      await owned(() => fs.mkdir(pending, { mode: 0o700 }))
      staged = true
      await owned(() => fs.chmod(pending, 0o700))
      // The desktop host descriptor is outside the sealed shared Core inventory.
      for (const name of await owned(() => fs.readdir(sourceRoot))) {
        if (name === 'desktop-host.json') continue
        await owned(() => fs.cp(path.join(sourceRoot, name), path.join(pending, name), {
          recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE,
        }))
      }
      await owned(() => verifyRootReadonlyTree(pending, true, assertCurrent))
      if ((await owned(() => verifyCoreRelease(pending))).inventory_sha256 !== release.inventory_sha256) fail()
      await owned(() => fs.chmod(pending, 0o755))
      await owned(() => fs.rename(pending, target))
      staged = false
      await syncDirectory(releases)
    }
    await owned(() => verifyRootReadonlyTree(target, false, assertCurrent))
    if ((await owned(() => verifyCoreRelease(target))).inventory_sha256 !== release.inventory_sha256) fail()
    const command = path.join(bin, 'crabot')
    if (!await owned(() => present(command))) {
      await owned(() => fs.copyFile(path.join(target, 'bin/crabot'), command, constants.COPYFILE_EXCL))
      await owned(() => fs.chmod(command, 0o755))
      await withFile(command, 'r', fd => owned(() => fd.sync()))
      await syncDirectory(bin)
    }
    await owned(() => verifyRootReadonlyFile(command))
    if (!((await owned(() => fs.lstat(command))).mode & 0o001)) fail()
    if (hash(await owned(() => fs.readFile(command))) !== launcher.sha256) fail()
    if (location.readCliSelection(installRoot) === null) await publish(selector, release.inventory_sha256 + '\n')
    assertCurrent()
    const selected = location.assertSelectedCli(target)
    if (selected?.id !== release.inventory_sha256 || selected.scope !== 'user' || selected.root !== installRoot) fail()
    return Object.freeze({ install_root: installRoot, core_root: target, core_id: release.inventory_sha256, command })
  } finally {
    if (staged) { assertCurrent(); await owned(() => fs.rm(pending, { recursive: true })) }
  }
}
