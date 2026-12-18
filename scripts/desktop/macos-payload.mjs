import { constants, promises as fs } from 'node:fs'
import path from 'node:path'
import build from '../lib/native-build.cjs'

// Native output can also contain a developer's old builds or test state.
// Only the current native management receipt set belongs in an offline Core.
export async function stageMacNativeBinaries(root, output, nodeVersion) {
  const source = build.standardDirectory(root), target = build.standardDirectory(output)
  const names = [...build.nativeFiles(), 'native-build.json']
  build.trustedPaths(root, names.map(name => path.join(source, name)))
  const signature = build.nativeSignature(root, nodeVersion)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.mkdir(target)
  for (const name of names) {
    const file = path.join(source, name), stat = await fs.lstat(file)
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid Mac native output ' + name)
    await fs.copyFile(file, path.join(target, name), constants.COPYFILE_EXCL)
  }
  const base = JSON.parse(await fs.readFile(path.join(target, 'native-build.json')))
  if (base.node !== nodeVersion || !build.nativeReady(output, target, signature)) {
    throw new Error('Mac native output does not match the current sources')
  }
}
