import fs from 'node:fs'
import path from 'node:path'
import { ExecutionControlError } from './execution-control-protocol.js'

export function matchesLinuxBindOptions(options: string[], readOnly = false): boolean {
  return options.includes('nodev') && options.includes('nosuid')
    && options.includes('ro') === readOnly && options.includes('rw') !== readOnly
}

/** Only the original sealed Root and its installed workspace producer run this code. */
export function systemWorkspacePython(): string {
  const root = path.resolve(__dirname, '../..')
  const { loadProductRuntime } = require('../../scripts/lib/product-runtime.cjs')
  const runtime = loadProductRuntime(root, { required: true })
  if (runtime.executables.node !== process.execPath) throw new ExecutionControlError('NOT_READY')
  const python = fs.realpathSync(path.join(runtime.pythonHome, 'bin/python3.12'))
  if (!python.startsWith(root + path.sep) || path.basename(python) !== 'python3.12') throw new ExecutionControlError('NOT_READY')
  return python
}

// Linux open_tree(2), mount_setattr(2), move_mount(2). No recursive clone, pathname or shell input.
const bind = `
import ctypes as c, os, stat
lib = c.CDLL(None, use_errno=True)
def checked(value):
    if value < 0:
        code = c.get_errno()
        raise OSError(code, os.strerror(code))
    return value
def attach(source, target, read_only=False):
    original, directory = os.fstat(source), os.fstat(target)
    if not stat.S_ISDIR(original.st_mode) or not stat.S_ISDIR(directory.st_mode):
        raise ValueError("workspace descriptor")
    empty_path, clone = 0x1000, 1
    tree = checked(lib.open_tree(source, b'', empty_path | clone | os.O_CLOEXEC))
    try:
        rdonly, nosuid, nodev = 1, 2, 4
        attr = (c.c_uint64 * 4)(nosuid | nodev | (rdonly if read_only else 0), 0, 0, 0)
        checked(lib.mount_setattr(tree, b'', empty_path, c.byref(attr), c.c_size_t(c.sizeof(attr))))
        if not os.path.samestat(original, os.fstat(tree)):
            raise ValueError("workspace source changed")
        flags = os.fstatvfs(tree).f_flag
        required = os.ST_NODEV | os.ST_NOSUID | (os.fstatvfs(source).f_flag & (os.ST_RDONLY | os.ST_NOEXEC))
        if read_only:
            required |= os.ST_RDONLY
        if flags & required != required:
            raise ValueError("workspace restrictions")
        from_empty, to_empty = 0x04, 0x40
        checked(lib.move_mount(tree, b'', target, b'', from_empty | to_empty))
    finally:
        os.close(tree)
`

export const systemWorkspaceBind = bind + 'attach(3, 4)\n'
export const systemReadOnlyWorkspaceBind = bind + 'attach(3, 4, True)\n'

// Test the same operation without publishing a test mount in the host namespace.
export const systemWorkspaceBindProbe = bind + `
checked(lib.unshare(0x20000))  # CLONE_NEWNS
checked(lib.mount(None, b'/', None, c.c_ulong(0x4000 | 0x40000), None))  # MS_REC | MS_PRIVATE
fd = os.open('/run', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
try:
    attach(fd, fd)
    required = os.ST_NODEV | os.ST_NOSUID
    if os.statvfs('/run').f_flag & required != required:
        raise ValueError("workspace probe")
finally:
    os.close(fd)
`
