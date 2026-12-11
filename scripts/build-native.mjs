#!/usr/bin/env node
// Build-time only. Runtime consumers never download headers or invoke a compiler.
import { promises as fs } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { downloadProductAsset } from './lib/product-prepare.mjs'
import { runBounded } from './lib/run-bounded.mjs'
import { developmentBuildState } from './lib/development-build.mjs'
import nativeBuild from './lib/native-build.cjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
if (args.length && (args.length !== 2 || args[0] !== '--output')) throw new Error('Usage: build-native.mjs [--output <isolated-directory>]')
const output = args.length ? resolve(args[1]) : nativeBuild.standardDirectory(root)
if (args.length && (dirname(output) !== join(root, '.desktop-build/upgrade-native') || !output.split(/[\\/]/).at(-1).startsWith('.preparing-'))) {
  throw new Error('Native bootstrap output must be its isolated preparation directory')
}
const signature = nativeBuild.nativeSignature(root)
const developmentState = developmentBuildState(join(root, 'crabot-native'), [await fs.readFile(fileURLToPath(import.meta.url), 'utf8')])
const cache = join(root, '.desktop-build', 'native')
for (const directory of [dirname(cache), cache]) {
  try { await fs.mkdir(directory, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
  nativeBuild.trustedPaths(root, [directory])
}
await fs.mkdir(output, { recursive: true })
nativeBuild.trustedPaths(root, [output])
await fs.rm(join(output, 'native-build.json'), { force: true })
const version = '22.22.3'
const headers = await downloadProductAsset({
  url: `https://nodejs.org/dist/v${version}/node-v${version}-headers.tar.gz`,
  sha256: '723b896d68a288e9877ea929538494afe8b5808f6fedc3358d2ad77307d1b393',
}, cache)
const systemTar = process.platform === 'win32' ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar'
const headerDirectory = join(output, '.headers')
await fs.mkdir(headerDirectory, { recursive: true })
await runBounded(systemTar, ['-xf', headers, '-C', headerDirectory])
const include = join(headerDirectory, `node-v${version}`, 'include', 'node')
const source = join(root, 'crabot-native', 'src', 'identity.cc')
const binary = join(output, 'crabot-native.node')
const cliSource = join(root, 'crabot-native/src/cli-launcher.cc')
const cliBinary = join(output, process.platform === 'win32' ? 'crabot.exe' : 'crabot')
const cleanupSource = join(root, 'crabot-native/src/removal-copy-cleanup.cc')
const cleanupBinary = join(output, 'crabot-copy-cleanup' + (process.platform === 'win32' ? '.exe' : ''))
if (process.platform === 'win32') {
  const library = await downloadProductAsset({
    url: `https://nodejs.org/dist/v${version}/win-x64/node.lib`,
    sha256: '0d8d8bcc11daea60f5dd4da414e72ccb785718345ec8fbec52cfc7d1a2326293',
  }, cache)
  // Discover only the Microsoft compiler already installed on the build machine.
  const vswhere = join(process.env['ProgramFiles(x86)'], 'Microsoft Visual Studio', 'Installer', 'vswhere.exe')
  const { stdout } = await promisify(execFile)(vswhere, ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'], { timeout: 15_000 })
  const installation = stdout.trim()
  if (!installation || installation.includes('\n')) throw new Error('Microsoft C++ build tools not found')
  const script = join(output, '.compile.cmd')
  await fs.writeFile(script, '@echo off\r\ncall "%CRABOT_NATIVE_VS%\\Common7\\Tools\\VsDevCmd.bat" -arch=x64 >nul\r\nif errorlevel 1 exit /b %errorlevel%\r\ncl.exe /nologo /LD /MT /EHsc /O2 /std:c++17 /I"%CRABOT_NATIVE_INCLUDE%" "%CRABOT_NATIVE_SOURCE%" "%CRABOT_NATIVE_HOST_HOOK%" /link "%CRABOT_NATIVE_LIBRARY%" Rstrtmgr.lib Advapi32.lib Shell32.lib User32.lib Iphlpapi.lib Ws2_32.lib Winhttp.lib delayimp.lib /DELAYLOAD:node.exe /OUT:"%CRABOT_NATIVE_BINARY%"\r\nif errorlevel 1 exit /b %errorlevel%\r\ncl.exe /nologo /MT /EHsc /O2 /std:c++17 "%CRABOT_CLI_SOURCE%" /link /OUT:"%CRABOT_CLI_BINARY%"\r\nif errorlevel 1 exit /b %errorlevel%\r\ncl.exe /nologo /MT /EHsc /O2 /std:c++17 "%CRABOT_CLEANUP_SOURCE%" /link Advapi32.lib /OUT:"%CRABOT_CLEANUP_BINARY%"\r\nif errorlevel 1 exit /b %errorlevel%\r\ncl.exe /nologo /MT /EHsc /O2 /std:c++17 /utf-8 "%CRABOT_INSTALL_DIRECTORY_SOURCE%" /link Advapi32.lib Rstrtmgr.lib User32.lib /OUT:"%CRABOT_INSTALL_DIRECTORY_BINARY%"\r\n')
  await fs.appendFile(script, 'if errorlevel 1 exit /b %errorlevel%\r\ncl.exe /nologo /MT /EHsc /O2 /std:c++17 "%CRABOT_HIDDEN_CONSOLE_SOURCE%" /link /OUT:"%CRABOT_HIDDEN_CONSOLE_BINARY%"\r\n')
  await runBounded('cmd.exe', ['/d', '/s', '/c', script], { cwd: output, env: { ...process.env,
    CRABOT_NATIVE_VS: installation, CRABOT_NATIVE_INCLUDE: include,
    CRABOT_NATIVE_SOURCE: source, CRABOT_NATIVE_LIBRARY: library, CRABOT_NATIVE_BINARY: binary,
    CRABOT_NATIVE_HOST_HOOK: join(root, 'crabot-native/src/win-host-hook.cc'),
    CRABOT_CLI_SOURCE: cliSource, CRABOT_CLI_BINARY: cliBinary,
    CRABOT_HIDDEN_CONSOLE_SOURCE: join(root, 'crabot-native/src/hidden-console-launcher.cc'),
    CRABOT_HIDDEN_CONSOLE_BINARY: join(output, 'crabot-hidden-console.exe'),
    CRABOT_CLEANUP_SOURCE: cleanupSource, CRABOT_CLEANUP_BINARY: cleanupBinary,
    CRABOT_INSTALL_DIRECTORY_SOURCE: join(root, 'crabot-native/src/windows-install-directory.cc'),
    CRABOT_INSTALL_DIRECTORY_BINARY: join(output, 'crabot-install-directory.exe'),
  } })
  await fs.rm(script)
  for (const name of await fs.readdir(output)) {
    if (/\.(obj|lib|exp)$/i.test(name)) await fs.rm(join(output, name))
  }
} else {
  await runBounded(process.env.CXX || 'c++', ['-std=c++17', '-O2', '-fPIC',
    ...(process.platform === 'darwin' ? ['-bundle', '-undefined', 'dynamic_lookup', '-mmacosx-version-min=14.0'] : ['-shared']),
    '-I' + include, source, '-o', binary])
  if (process.platform === 'linux') {
    await runBounded(process.env.CXX || 'c++', ['-x', 'c', '-std=c11', '-O2', '-fPIC', '-shared', '-I' + include,
      join(root, 'crabot-native/src/linux-owner-subject.c'), '-ldl', '-o', join(output, 'crabot-owner-subject.node')])
  }
  await runBounded(process.env.CXX || 'c++', ['-std=c++17', '-O2',
    ...(process.platform === 'darwin' ? ['-mmacosx-version-min=14.0'] : []), cliSource, '-o', cliBinary])
  await runBounded(process.env.CXX || 'c++', ['-std=c++17', '-O2',
    ...(process.platform === 'darwin' ? ['-mmacosx-version-min=14.0'] : []), cleanupSource, '-o', cleanupBinary])
  if (process.platform === 'darwin') {
    const owner = join(output, 'crabot-user-sandbox-owner')
    await runBounded('xcrun', ['clang', '-fobjc-arc', '-fblocks', '-O2', '-mmacosx-version-min=14.0',
      join(root, 'crabot-native/src/macos-user-sandbox-owner.m'), '-o', owner,
      '-Wl,-sectcreate,__TEXT,__info_plist,' + join(root, 'crabot-native/src/macos-user-sandbox-owner.plist'),
      '-framework', 'Foundation', '-framework', 'LocalAuthentication', '-framework', 'Security',
      '-framework', 'SystemConfiguration', '-lbsm'])
    await runBounded('codesign', ['--force', '--sign', '-', '--options', 'runtime', '--identifier', 'org.crabot.user-sandbox-owner', owner])
  }
}
await fs.rm(headerDirectory, { recursive: true })
await runBounded(process.execPath, [join(root, 'scripts/lib/native-probe.cjs'), output], { timeout: 30000 })
nativeBuild.writeNativeReceipt(root, output, signature)
if (process.platform === 'darwin') {
  const vm = join(output, 'crabot-user-sandbox-vm')
  await fs.rm(join(output, 'macos-user-vm-build.json'), { force: true })
  const vmSignature = nativeBuild.macUserSandboxVmSignature(root, signature)
  await runBounded('xcrun', ['clang', '-fobjc-arc', '-fblocks', '-O2', '-mmacosx-version-min=14.0',
    join(root, 'crabot-native/src/macos-user-sandbox-vm.m'), '-o', vm, '-framework', 'Foundation', '-framework', 'Virtualization'])
  await runBounded('codesign', ['--force', '--sign', '-', '--options', 'runtime', '--identifier', 'org.crabot.user-sandbox-vm',
    '--entitlements', join(root, 'crabot-native/src/macos-user-sandbox-vm.entitlements.plist'), vm])
  await runBounded(vm, ['--probe'], { timeout: 10000, maxBuffer: 8192 })
  nativeBuild.writeMacUserSandboxVmReceipt(root, output, signature, vmSignature)
}
if (!args.length) developmentState.commit() // Bootstrap output is not a standard build receipt.
console.log('Native process identity helper built: ' + process.platform + '-' + process.arch)
