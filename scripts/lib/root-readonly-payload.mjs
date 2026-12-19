// Code-tree filesystem mechanics only; callers own installation and runtime lifecycle.
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { verifyRootOwnedPath } from './root-protected-path.mjs'

const fail = message => { throw Object.assign(new Error(message), { code: 'CRABOT_CLI_INSTALLATION' }) }
async function present(file) { try { return await fs.lstat(file) } catch (error) { if (error.code === 'ENOENT') return null; throw error } }

// Only freshly created shared directories are made public. Existing private or
// employee-writable paths are rejected rather than having their permissions widened.
export async function ensureRootReadonlyDirectory(directory, assertOwner = () => {}) {
  assertOwner()
  if (!await present(directory)) {
    await ensureRootReadonlyDirectory(path.dirname(directory), assertOwner)
    assertOwner()
    let created = false
    try { await fs.mkdir(directory, { mode: 0o755 }); created = true }
    catch (error) { if (error.code !== 'EEXIST') throw error }
    assertOwner()
    if (created) { await fs.chmod(directory, 0o755); assertOwner() }
  }
  assertOwner()
  verifyRootOwnedPath(directory, true)
  for (let current = directory;; current = path.dirname(current)) {
    if (!((await fs.lstat(current)).mode & 0o001)) fail('共享安装目录不可由员工访问：' + current)
    if (current === '/') break
  }
}
export async function verifyRootReadonlyFile(file) {
  const stat = await fs.lstat(file)
  if (!stat.isFile() || stat.uid !== 0 || stat.mode & 0o7022 || !(stat.mode & 0o004)) fail('共享安装文件并非管理员所有且员工只读：' + file)
}
export async function verifyRootReadonlyTree(root, claim = false, assertOwner = () => {}) {
  assertOwner()
  // claim is used only inside a new root-private staging tree. Never adopt an
  // already published tree: an employee may still hold an old writable handle.
  const directory = await fs.lstat(root)
  assertOwner()
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== 0
    || (claim ? (directory.mode & 0o777) !== 0o700 : directory.mode & 0o7022 || (directory.mode & 0o005) !== 0o005)) fail('共享核心目录归属或权限无法核验。')
  async function walk(file) {
    assertOwner()
    const stat = await fs.lstat(file)
    assertOwner()
    if (stat.isSymbolicLink()) {
      const target = path.relative(root, await fs.realpath(file))
      if (target === '..' || target.startsWith('..' + path.sep) || path.isAbsolute(target)) fail('共享核心链接超出安装目录。')
      if (claim) { await fs.lchown(file, 0, 0); assertOwner() }
      else if (stat.uid !== 0) fail('共享核心链接并非管理员所有：' + file)
      return
    }
    if (!stat.isFile() && !stat.isDirectory()) fail('共享核心包含不支持的文件。')
    if (claim) { await fs.chown(file, 0, 0); assertOwner() }
    else if (stat.uid !== 0) fail('共享核心并非管理员所有：' + file)
    if (stat.mode & 0o7022 || !(stat.mode & 0o004) || (stat.isDirectory() || stat.mode & 0o111) && !(stat.mode & 0o001)) fail('共享核心权限不支持员工只读运行：' + file)
    if (stat.isDirectory()) for (const name of await fs.readdir(file)) await walk(path.join(file, name))
  }
  // The staging root remains 0700 until the complete payload is verified.
  for (const name of await fs.readdir(root)) await walk(path.join(root, name))
}
