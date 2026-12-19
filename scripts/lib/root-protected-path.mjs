// Filesystem ownership only; no user, maintenance, process or lifecycle effects.
import fs from 'node:fs'
import path from 'node:path'

export function verifyRootOwnedPath(file, directory) {
  file = path.resolve(file)
  for (let current = file;; current = path.dirname(current)) {
    const stat = fs.lstatSync(current)
    if (stat.isSymbolicLink() || stat.uid !== 0 || stat.mode & 0o022 || current === file && !(directory ? stat.isDirectory() : stat.isFile())
      || current !== file && !stat.isDirectory()) throw Object.assign(new Error('共享安装路径并非管理员只读：' + current + '（uid=' + stat.uid + '，mode=' + (stat.mode & 0o7777).toString(8) + '）；未执行。'), { code: 'CRABOT_ROOT_PATH_UNVERIFIED' })
    if (current === '/') break
  }
  return file
}
