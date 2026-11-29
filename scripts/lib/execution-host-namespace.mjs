// Fixed platform network identity. No task paths, permissions or namespace entry.
import fs from 'node:fs'
import path from 'node:path'

export const executionHostNamespaceDirectory = '/var/lib/crabot-execution'
const fail = reason => { throw Object.assign(new Error('宿主网络引用无法核验；保留原材料，由管理员检查原绑定后显式重试。'),
  { code: 'CRABOT_EXECUTION_INSTALL_UNVERIFIED', install_reason: reason }) }
const invalid = () => fail('host_namespace_unverified')
const identity = file => {
  const s = fs.statSync(file, { bigint: true })
  return { device: s.dev.toString(), inode: s.ino.toString() }
}
const same = (a, b) => a.device === b.device && a.inode === b.inode
const quantity = value => typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) <= 0xffffffffffffffffn

export function assertExecutionHostMountNamespace() {
  try {
    if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0
      || !same(identity('/proc/self/ns/mnt'), identity('/proc/1/ns/mnt'))) throw new Error()
  } catch { fail('host_mount_namespace_unverified') }
}

export function parseExecutionHostNamespace(value, binding) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== 'boot_id,core_id,device,inode,profile_sha256,version'
    || value.version !== 1 || !quantity(value.device) || !quantity(value.inode)
    || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.boot_id)
    || !['core_id', 'profile_sha256'].every(k => typeof value[k] === 'string' && /^[a-f0-9]{64}$/.test(value[k]))
    || !['boot_id', 'core_id', 'profile_sha256'].every(k => value[k] === binding[k])) invalid()
  return Object.freeze({ ...value })
}

export function verifyExecutionHostNamespaceMount(text, file, inode) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 1048576) invalid()
  const entries = text.trim().split('\n').map(line => line.split(' ')).filter(fields => fields[4] === file)
  if (entries.length !== 1) invalid()
  const fields = entries[0], separator = fields.indexOf('-'), options = fields[5]?.split(',') ?? []
  if (separator < 6 || fields.length !== separator + 4 || fields[3] !== 'net:[' + inode + ']'
    || fields[separator + 1] !== 'nsfs' || !['ro', 'nosuid', 'nodev', 'noexec'].every(flag => options.includes(flag))
    || options.includes('rw')) invalid()
}

function protectedDirectory(directory) {
  if (directory !== path.resolve(directory) || fs.realpathSync(directory) !== directory) invalid()
  for (let current = directory;; current = path.dirname(current)) {
    const s = fs.lstatSync(current)
    if (!s.isDirectory() || s.uid !== 0 || s.mode & 0o022
      || current === directory && (s.mode & 0o7777) !== 0o700) invalid()
    if (current === '/') return
  }
}

function readBounded(file, maximum, privateFile = false) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const s = fs.fstatSync(fd)
    if (!s.isFile() || s.uid !== 0 || s.nlink !== 1 || s.size > maximum
      || privateFile && (s.mode & 0o7777) !== 0o600) invalid()
    const bytes = Buffer.alloc(maximum + 1);let size = 0, n = 0
    while (size < bytes.length && (n = fs.readSync(fd, bytes, size, bytes.length - size, null)) > 0) size += n
    if (size > maximum) invalid()
    return bytes.subarray(0, size).toString('utf8')
  } finally { fs.closeSync(fd) }
}

// Directory override is for root filesystem probes only; production uses the fixed default.
export function readExecutionHostNamespace(binding, directory = executionHostNamespaceDirectory) {
  try {
    if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0) invalid()
    protectedDirectory(directory)
    const value = parseExecutionHostNamespace(JSON.parse(readBounded(path.join(directory, 'host-netns.json'), 1024, true)), binding)
    const file = path.join(directory, 'host-netns'), before = fs.lstatSync(file, { bigint: true })
    if (!before.isFile() || before.uid !== 0n || before.nlink !== 1n || fs.realpathSync(file) !== file) invalid()
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const pinned = fs.fstatSync(fd, { bigint: true })
      if (pinned.dev !== before.dev || pinned.ino !== before.ino || fs.statfsSync(file, { bigint: true }).type !== 0x6e736673n
        || !same({ device: pinned.dev.toString(), inode: pinned.ino.toString() }, value)) invalid()
      verifyExecutionHostNamespaceMount(readBounded('/proc/self/mountinfo', 1048576), file, value.inode)
      if (!same(identity(file), value)) invalid()
      return value
    } finally { fs.closeSync(fd) }
  } catch { invalid() }
}

export function assertExecutionHostNetwork(binding, directory = executionHostNamespaceDirectory) {
  const reference = readExecutionHostNamespace(binding, directory)
  if (!same(identity('/proc/self/ns/net'), reference)) invalid()
}
