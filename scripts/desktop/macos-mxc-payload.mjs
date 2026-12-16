// Required ARM64 bytes from the signed @microsoft/mxc-sdk 1.2.0 package.
// Keep the upstream license with the executable when staging an offline Core.
import { createHash } from 'node:crypto'
import { promises as fs, constants } from 'node:fs'
import path from 'node:path'

const directory = 'crabot-native/vendor/mxc/1.2.0/darwin-arm64'
const entries = [
  ['mxc-exec-mac', 4780928, '6151d6c9ef6d690d7d0602009c14a21ff0316e4feb7cdb595c89fdd03cce1af9', 0o755],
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
