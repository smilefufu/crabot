import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

const release = 'crabot-native/build/Release'
const runtime = ['crabot-native.node', 'crabot-hidden-console.exe']
const desktop = [...runtime, 'crabot.exe', 'crabot-install-directory.exe', 'crabot-copy-cleanup.exe']

// Use only the build host's receipt, even when verifying an extracted archive.
async function readProgram(directory, name, files) {
  const file = path.join(directory, name)
  if (!(await fs.lstat(file)).isFile() || await fs.realpath(file) !== file) throw new Error('Invalid Windows program path: ' + name)
  const bytes = await fs.readFile(file)
  if (!bytes.length || createHash('sha256').update(bytes).digest('hex') !== files?.[name]) throw new Error('Invalid Windows program: ' + name)
  return bytes
}

export async function stageWindowsNativePrograms(root, output) {
  const source = path.join(await fs.realpath(root), release), target = path.join(output, release)
  const receipt = await fs.readFile(path.join(source, 'native-build.json'))
  const { files } = JSON.parse(receipt)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.mkdir(target)
  for (const name of desktop) await fs.writeFile(path.join(target, name), await readProgram(source, name, files))
  await fs.writeFile(path.join(target, 'native-build.json'), receipt)
}

export async function verifyWindowsExecutionPrograms(root, output) {
  const { files } = JSON.parse(await fs.readFile(path.join(root, release, 'native-build.json'), 'utf8'))
  const staged = await fs.realpath(output)
  await readProgram(path.join(staged, 'bin'), 'crabot.exe', files)
  for (const name of runtime) await readProgram(path.join(staged, release), name, files)
}

// A JS wrapper alone cannot prove the packaged addon has the underlying operation.
export function verifyWindowsExecutionBindings(native, binding) {
  for (const method of ['inspectProcess', 'inspectProcessBirth', 'getSystemBootIdentity', 'isProcessExited', 'tryFileLock', 'releaseFileLock', 'isFileLockHeld',
    'pinDirectory', 'releaseDirectoryPin', 'inspectDirectoryFileId', 'createPrivateDirectory',
    'isPrivateDirectory', 'isPrivateFile', 'isOwnerOnlyFile', 'writePrivateFile',
    'createProcessJob', 'assignProcessToJob', 'terminateProcessJob', 'inspectProcessJob', 'closeProcessJob',
    'createPipeServer', 'acceptPipe', 'closePipeServer', 'inspectPeer', 'readPipe', 'writePipe']) {
    if (typeof native[method] !== 'function') throw new Error('Release Windows native addon is missing ' + method)
    if (typeof binding[method] !== 'function') throw new Error('Release Windows execution binding is missing ' + method)
  }
}
