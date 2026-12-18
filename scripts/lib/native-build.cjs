// Source build receipts only. No addon import, network access or compilation here.
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')

const failure = message => Object.assign(new Error(`原生组件：${message}；请先运行 crabot upgrade 完成准备。`), { code: 'CRABOT_NATIVE_PREPARATION' })
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const standardDirectory = root => path.join(root, 'crabot-native/build/Release')
const nativeFiles = () => ['crabot-native.node', process.platform === 'win32' ? 'crabot.exe' : 'crabot',
  'crabot-copy-cleanup' + (process.platform === 'win32' ? '.exe' : ''),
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
    const readEnv = name => process.env[Object.keys(process.env).find(key => key.toUpperCase() === name)]
    const systemRoot = readEnv('SYSTEMROOT')
    if (!systemRoot) throw failure('无法定位 Windows 系统权限检查工具')
    // On Windows ARM64, Windows PowerShell 5.1 (.NET Framework 4.8) takes ~20-30s per cold
    // spawn on hosted runners. Prefer native PowerShell 7 under admin-owned ProgramFiles when
    // installed as a regular file, keeping the exact same SID/bitmask ACL policy and falling
    // back to Windows PowerShell 5.1 (with a 60s budget on ARM64) when absent.
    let shell = path.join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
    let useCore = false
    if (process.arch === 'arm64') {
      // Stripped-env child launchers omit PROGRAMFILES; fall back to the admin-owned Program Files on SYSTEMROOT's drive.
      const systemDrive = path.win32.parse(systemRoot).root
      const programFiles = readEnv('PROGRAMFILES') || (systemDrive ? path.join(systemDrive, 'Program Files') : '')
      if (programFiles) {
        const candidate = path.join(programFiles, 'PowerShell/7/pwsh.exe')
        try {
          const stat = fs.lstatSync(candidate)
          if (!stat.isSymbolicLink() && stat.isFile()) { shell = candidate; useCore = true }
        } catch {}
      }
    }
    // Rights that change what is already there. The two lowest bits rewrite the
    // content of a file, but only add an entry to a directory: every input and
    // output is checked on its own and built from a fixed list, so an entry
    // added beside them changes nothing that is compiled or loaded.
    const writable = 0xD0150, rights = directory => String(directory ? writable : writable | 0x6)
    // Authenticated Users has no write right on a normal profile or Program
    // Files, but the hosted Windows runners grant it Modify on the checkout, so
    // the same tree passes or fails from one runner to the next. The user running
    // the build is in that group, so what it may write is not foreign.
    const readAcl = useCore
      ? 'Microsoft.PowerShell.Security\\Get-Acl -LiteralPath ("Microsoft.PowerShell.Core\\FileSystem::"+$p)'
      : 'if($d){[IO.Directory]::GetAccessControl($p)}else{[IO.File]::GetAccessControl($p)}'
    const script = '$ErrorActionPreference="Stop";$allowed=@([Security.Principal.WindowsIdentity]::GetCurrent().User.Value,"S-1-5-18","S-1-5-32-544","S-1-5-11");'
      + 'foreach($p in (ConvertFrom-Json $env:CRABOT_NATIVE_CHECK_PATHS)){'
      + '$d=[IO.Directory]::Exists($p);$a=' + readAcl + ';'
      + 'if($a.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $allowed){throw ("Foreign native owner: "+$p)};'
      + '$w=if($d){$env:CRABOT_NATIVE_DIRECTORY_RIGHTS}else{$env:CRABOT_NATIVE_FILE_RIGHTS};'
      + 'foreach($r in $a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){'
      + 'if($r.AccessControlType -eq "Allow" -and ($r.FileSystemRights.value__ -band [int]$w) -and $r.IdentityReference.Value -notin $allowed){'
      + 'throw ("Writable native path: "+$p+" "+$r.IdentityReference.Value+" "+$r.FileSystemRights)}}}'
    const env = { ...process.env, CRABOT_NATIVE_CHECK_PATHS: JSON.stringify([...checked]),
      CRABOT_NATIVE_DIRECTORY_RIGHTS: rights(true), CRABOT_NATIVE_FILE_RIGHTS: rights(false),
      ...(useCore ? { POWERSHELL_UPDATECHECK: 'Off', POWERSHELL_TELEMETRY_OPTOUT: '1' } : {}) }
    execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: !useCore && process.arch === 'arm64' ? 60000 : 30000, stdio: 'pipe', windowsHide: true, env })
  }
}

function nativeSignature(root, nodeVersion = process.version) {
  const files = ['scripts/build-native.mjs', 'scripts/lib/native-build.cjs', 'scripts/lib/native-probe.cjs']
  function visit(directory) {
    for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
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

module.exports = { failure, isSourceTree, nativeFiles, trustedPaths, nativeSignature, nativeReady,
  standardDirectory, bootstrapDirectory, writeNativeReceipt, resolveNative }
