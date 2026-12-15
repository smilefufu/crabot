// Build host only. Never use an installed VM's initrd, registrations or disk as an input.
import { createHash } from 'node:crypto'
import { constants, promises as fs } from 'node:fs'
import path from 'node:path'
import { verifyCoreRelease } from '../lib/core-release.mjs'

const receiver = ['scripts/execution/macos-user-guest-init.sh', 'scripts/lib/macos_user_guest_activation.py',
  'scripts/lib/macos_user_guest_handoff.py', 'scripts/lib/macos_user_guest_session.py',
  'scripts/lib/crabot-mac-guest-vsock.socket', 'scripts/lib/crabot-mac-guest-vsock@.service']
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

// Fixed newc members only. https://docs.kernel.org/driver-api/early-userspace/buffer-format.html
function member(ino, name, mode, body = Buffer.alloc(0)) {
  const label = Buffer.from(name + '\0')
  const fields = [ino, mode, 0, 0, 1, 0, body.length, 0, 0, 0, 0, label.length, 0]
  const header = Buffer.from('070701' + fields.map(n => n.toString(16).padStart(8, '0')).join(''))
  return Buffer.concat([header, label, Buffer.alloc(-(header.length + label.length) & 3), body, Buffer.alloc(-body.length & 3)])
}

export async function readMacGuestSource(directory, { version, arch, commit }) {
  const root = await fs.realpath(directory)
  const release = await verifyCoreRelease(root, { version, platform: 'linux', arch })
  if (!['arm64', 'x64'].includes(arch) || release.version !== version || release.commit !== commit || release.source_dirty) {
    throw new Error('Mac guest requires a clean Linux Core from the same source, version and architecture')
  }
  const index = await fs.readFile(path.join(root, 'core-files.json'))
  if (sha(index) !== release.inventory_sha256) throw new Error('Linux Core inventory changed while assembling Mac guest')
  const { files } = JSON.parse(index)
  async function read(name, maximum) {
    const file = path.join(root, name), item = files[name]
    if (item?.type !== 'file' || item.size < 1 || item.size > maximum || item.mode & 0o022 || await fs.realpath(file) !== file) {
      throw new Error('Missing or invalid Mac guest input ' + name)
    }
    const fd = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await fd.stat()
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== item.size || (stat.mode & 0o777) !== item.mode) throw new Error('Invalid Mac guest file ' + name)
      const body = Buffer.alloc(item.size)
      for (let position = 0; position < body.length;) {
        const { bytesRead } = await fd.read(body, position, body.length - position, position)
        if (!bytesRead) throw new Error('Truncated Mac guest file ' + name)
        position += bytesRead
      }
      if ((await fd.stat()).size !== item.size || sha(body) !== item.sha256) throw new Error('Changed Mac guest file ' + name)
      return body
    } finally { await fd.close() }
  }
  const parts = [member(1, 'crabot-guest', 0o040755)]
  for (const name of receiver) {
    const body = await read(name, name.endsWith('.py') ? 65536 : 4096)
    if (!body.equals(await fs.readFile(new URL('../../' + name, import.meta.url)))) throw new Error('Stale Mac guest receiver ' + name)
    parts.push(member(parts.length + 1, 'crabot-guest/' + path.basename(name), 0o100644, body))
  }
  parts.push(member(0, 'TRAILER!!!', 0))
  const profile = await read('execution-profile.json', 32768)
  if (JSON.parse(profile).arch !== (arch === 'x64' ? 'amd64' : 'arm64')) throw new Error('Wrong Mac guest profile architecture')
  const catalogue = await read('builtin-mcp-catalog.json', 256 * 1024)
  return { guest_core_id: release.inventory_sha256, receiver: Buffer.concat(parts), profile, catalogue }
}
