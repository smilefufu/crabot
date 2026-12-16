// Required ARM64 bytes from the signed @microsoft/mxc-sdk 1.2.0 package.
// Keep the upstream license with the executable when staging an offline Core.
import { createHash } from 'node:crypto'
import { promises as fs, constants } from 'node:fs'
import path from 'node:path'
import material from '../lib/macos-seatbelt-material.cjs'

const { directory, binaries } = material
const entries = [
  ...binaries.map(file => [file.name, file.size, file.sha256, file.mode]),
  ['LICENSE.md', 1140, 'd9a1b1e30d633d5732ea18e3cba9538d293ebc53e1a9e4e96ab739e0c5c4f1cb', 0o644],
]

export async function stageMacMxcPayload(root, output) {
  const source = path.join(await fs.realpath(root), directory)
  if (await fs.realpath(source) !== source) throw new Error('Unexpected Mac Seatbelt input directory')
  const checked = []
  for (const [name, size, sha256, mode] of entries) {
    const file = await fs.open(path.join(source, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.size !== size) throw new Error('Invalid Mac Seatbelt input: ' + name)
      const bytes = await file.readFile()
      if (bytes.length !== size || createHash('sha256').update(bytes).digest('hex') !== sha256) {
        throw new Error('Invalid Mac Seatbelt input: ' + name)
      }
      checked.push({ name, mode, bytes })
    } finally { await file.close() }
  }
  const target = path.join(output, directory)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.mkdir(target)
  try {
    for (const { name, mode, bytes } of checked) await fs.writeFile(path.join(target, name), bytes, { flag: 'wx', mode })
  } catch (error) {
    await fs.rm(target, { recursive: true, force: true })
    throw error
  }
}
