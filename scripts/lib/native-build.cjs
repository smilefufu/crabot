// Source build receipts only. No addon import, network access or compilation here.
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')

const failure = message => Object.assign(new Error(`原生组件：${message}；请先运行 crabot upgrade 完成准备。`), { code: 'CRABOT_NATIVE_PREPARATION' })
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const macVmSources = ['macos-user-sandbox-vm.m', 'macos-user-sandbox-vm.entitlements.plist']
const standardDirectory = root => path.join(root, 'crabot-native/build/Release')
const nativeFiles = () => ['crabot-native.node', process.platform === 'win32' ? 'crabot.exe' : 'crabot',
  'crabot-copy-cleanup' + (process.platform === 'win32' ? '.exe' : ''),
  ...(process.platform === 'darwin' ? ['crabot-user-sandbox-owner'] : []),
  ...(process.platform === 'linux' ? ['crabot-owner-subject.node'] : []),
  ...(process.platform === 'win32' ? ['crabot-install-directory.exe', 'crabot-hidden-console.exe'] : [])]
const isSourceTree = root => fs.existsSync(path.join(root, '.git'))
  && !['core-release.json', 'core-files.json', 'product-runtime.json', '.product-runtime', 'desktop-host.json'].some(name => fs.existsSync(path.join(root, name)))

function trustedPaths(root, files) {
  const checked = new Set([root])
  for (const file of files) {
    const relative = path.relative(root, file)
    if (relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) throw failure('构建路径超出源码根')
    let current = root
    for (const part of relative.split(path.sep).filter(Boolean)) { current = path.join(current, part); checked.add(current) }
  }
  for (const file of checked) {
    const stat = fs.lstatSync(file)
    if (stat.isSymbolicLink() || !stat.isFile() && !stat.isDirectory()) throw failure('构建路径归属或写权限无法核验')
    if (process.platform !== 'win32') {
      const foreignOwner = stat.uid !== process.getuid() && stat.uid !== 0
      if (foreignOwner || stat.mode & 0o022) throw failure('构建路径归属或写权限无法核验')
    }
  }
  if (process.platform === 'win32') {
    // Node's Windows stat does not expose ACLs. Observe them before loading any addon.
    // Worker process.env keys are case-sensitive, unlike the main Windows thread.
    const systemRoot = process.env[Object.keys(process.env).find(key => key.toUpperCase() === 'SYSTEMROOT')]
    if (!systemRoot) throw failure('无法定位 Windows 系统权限检查工具')
    // Rights that change what is already there. The two lowest bits rewrite the
    // content of a file, but only add an entry to a directory: every input and
    // output is checked on its own and built from a fixed list, so an entry
    // added beside them changes nothing that is compiled or loaded.
    const writable = 0xD0150, rights = directory => String(directory ? writable : writable | 0x6)
    // Authenticated Users has no write right on a normal profile or Program
    // Files, but the hosted Windows runners grant it Modify on the checkout, so
    // the same tree passes or fails from one runner to the next. The user running
    // the build is in that group, so what it may write is not foreign.
    const script = '$ErrorActionPreference="Stop";$allowed=@([Security.Principal.WindowsIdentity]::GetCurrent().User.Value,"S-1-5-18","S-1-5-32-544","S-1-5-11");'
      + 'foreach($p in (ConvertFrom-Json $env:CRABOT_NATIVE_CHECK_PATHS)){'
      + '$d=[IO.Directory]::Exists($p);$a=if($d){[IO.Directory]::GetAccessControl($p)}else{[IO.File]::GetAccessControl($p)};'
      + 'if($a.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $allowed){throw ("Foreign native owner: "+$p)};'
      + '$w=if($d){$env:CRABOT_NATIVE_DIRECTORY_RIGHTS}else{$env:CRABOT_NATIVE_FILE_RIGHTS};'
      + 'foreach($r in $a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){'
      + 'if($r.AccessControlType -eq "Allow" -and ($r.FileSystemRights.value__ -band [int]$w) -and $r.IdentityReference.Value -notin $allowed){'
      + 'throw ("Writable native path: "+$p+" "+$r.IdentityReference.Value+" "+$r.FileSystemRights)}}}'
    execFileSync(path.join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 30000, stdio: 'pipe', windowsHide: true,
        env: { ...process.env, CRABOT_NATIVE_CHECK_PATHS: JSON.stringify([...checked]),
          CRABOT_NATIVE_DIRECTORY_RIGHTS: rights(true), CRABOT_NATIVE_FILE_RIGHTS: rights(false) } })
  }
}

function nativeSignature(root, nodeVersion = process.version) {
  const files = ['scripts/build-native.mjs', 'scripts/lib/native-build.cjs', 'scripts/lib/native-probe.cjs']
  function visit(directory) {
    for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      // Optional VM inputs have their own source receipt; they cannot revoke the management base.
      if (directory === 'crabot-native/src' && macVmSources.includes(entry.name)) continue
      const name = path.join(directory, entry.name)
      if (entry.isDirectory()) visit(name)
      else if (entry.isFile()) files.push(name)
      else throw failure('原生构建输入不是普通文件')
    }
  }
  visit('crabot-native/src')
  trustedPaths(root, files.map(file => path.join(root, file)))
  const hash = createHash('sha256').update(JSON.stringify([process.platform, process.arch, nodeVersion, process.env.CXX || 'c++']))
  for (const file of files) hash.update(file.split(path.sep).join('/')).update(fs.readFileSync(path.join(root, file)))
  return hash.digest('hex')
}

function nativeReady(root, directory, signature) {
  try {
    const files = nativeFiles(), receipt = path.join(directory, 'native-build.json')
    trustedPaths(root, [receipt, ...files.map(name => path.join(directory, name))])
    const record = JSON.parse(fs.readFileSync(receipt, 'utf8'))
    if (!record || !/^v\d+\.\d+\.\d+$/.test(record.node)) return false
    // The dev GUI consumes the same Node-API-only build, despite Electron's embedded Node version.
    signature ??= nativeSignature(root, process.versions.electron ? record.node : process.version)
    return record.signature === signature && record.files && Object.keys(record.files).sort().join() === [...files].sort().join()
      && files.every(name => record.files[name] === sha(fs.readFileSync(path.join(directory, name))))
  } catch (error) {
    if (['ENOENT', 'EACCES', 'CRABOT_NATIVE_PREPARATION'].includes(error.code) || error instanceof SyntaxError) return false
    throw error
  }
}

function writeNativeReceipt(root, directory, signature) {
  if (nativeSignature(root) !== signature) throw failure('构建期间输入发生变化')
  const files = Object.fromEntries(nativeFiles().map(name => [name, sha(fs.readFileSync(path.join(directory, name)))]))
  fs.writeFileSync(path.join(directory, 'native-build.json'), JSON.stringify({ signature, node: process.version, files }) + '\n', { mode: process.getuid?.() === 0 ? 0o644 : 0o600 })
}

const bootstrapDirectory = (root, signature) => path.join(root, '.desktop-build/upgrade-native', signature)
function resolveNative(root) {
  if (!isSourceTree(root)) return path.join(standardDirectory(root), 'crabot-native.node')
  const signature = process.versions.electron ? undefined : nativeSignature(root)
  const directories = signature ? [bootstrapDirectory(root, signature), standardDirectory(root)] : [standardDirectory(root)]
  for (const directory of directories) {
    if (nativeReady(root, directory, signature)) return path.join(directory, 'crabot-native.node')
  }
  throw failure('缺少与当前源码匹配的原生组件')
}

function resolveMacUserSandboxOwner(root) {
  if (process.platform !== 'darwin') throw failure('当前平台不支持 macOS 本人确认')
  const program = path.join(path.dirname(resolveNative(root)), 'crabot-user-sandbox-owner')
  trustedPaths(root, [program])
  if (!fs.statSync(program).isFile() || !(fs.statSync(program).mode & 0o111)) throw failure('本人确认程序不可用')
  return program
}

function readMacVmBuildFile(file, maximum) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maximum) throw Error('unqualified')
    const bytes = Buffer.alloc(maximum + 1)
    let length = 0, count
    while (length < bytes.length && (count = fs.readSync(fd, bytes, length, bytes.length - length, null)) > 0) length += count
    if (length > maximum) throw Error('unqualified')
    return bytes.subarray(0, length)
  } finally { fs.closeSync(fd) }
}

function resolveMacUserSandboxVm(root) {
  if (process.platform !== 'darwin') throw failure('当前平台不支持 macOS 私有虚拟机')
  const directory = path.dirname(resolveNative(root)), program = path.join(directory, 'crabot-user-sandbox-vm')
  try {
    const receipt = path.join(directory, 'macos-user-vm-build.json')
    trustedPaths(root, [program, receipt])
    const base = JSON.parse(readMacVmBuildFile(path.join(directory, 'native-build.json'), 8192))
    const record = JSON.parse(readMacVmBuildFile(receipt, 1024))
    if (!record || Object.keys(record).sort().join(',') !== 'base_signature,sha256,signature,version' || record.version !== 1
      || !/^[0-9a-f]{64}$/.test(record.signature) || record.base_signature !== base.signature
      || isSourceTree(root) && record.signature !== macUserSandboxVmSignature(root, base.signature)
      || record.sha256 !== sha(readMacVmBuildFile(program, 8 * 1024 * 1024)) || !(fs.statSync(program).mode & 0o111)) throw Error('unqualified')
    return program
  } catch {
    throw Object.assign(new Error('私有虚拟机运行程序来源无法核验；请重新准备所选发行的沙盒组件。'), { code: 'CRABOT_NATIVE_PREPARATION' })
  }
}

function macUserSandboxVmSignature(root, signature) {
  const files = macVmSources.map(name => path.join(root, 'crabot-native/src', name))
  trustedPaths(root, files)
  const hash = createHash('sha256').update(signature)
  files.forEach((file, i) => hash.update(macVmSources[i]).update(readMacVmBuildFile(file, 1024 * 1024)))
  return hash.digest('hex')
}

function writeMacUserSandboxVmReceipt(root, directory, signature, vmSignature = macUserSandboxVmSignature(root, signature)) {
  if (process.platform !== 'darwin' || nativeSignature(root) !== signature || !nativeReady(root, directory, signature)) throw failure('虚拟机来源或基础原生构建发生变化')
  if (macUserSandboxVmSignature(root, signature) !== vmSignature) throw failure('虚拟机构建期间输入发生变化')
  const program = path.join(directory, 'crabot-user-sandbox-vm')
  trustedPaths(root, [program])
  fs.writeFileSync(path.join(directory, 'macos-user-vm-build.json'), JSON.stringify({ version: 1, base_signature: signature, signature: vmSignature,
    sha256: sha(readMacVmBuildFile(program, 8 * 1024 * 1024)) }) + '\n', { flag: 'wx', mode: process.getuid?.() === 0 ? 0o644 : 0o600 })
}

module.exports = { failure, isSourceTree, nativeFiles, trustedPaths, nativeSignature, nativeReady,
  standardDirectory, bootstrapDirectory, writeNativeReceipt, resolveNative, resolveMacUserSandboxOwner,
  macUserSandboxVmSignature, writeMacUserSandboxVmReceipt, resolveMacUserSandboxVm }
