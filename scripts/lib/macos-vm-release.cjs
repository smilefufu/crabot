const fs = require('node:fs')
const { execFile } = require('node:child_process')
const { finished } = require('node:stream/promises')
const { promisify, isDeepStrictEqual } = require('node:util')
const build = require('./native-build.cjs')
const execute = promisify(execFile)

const { verifySelectedMacRelease: verifyMacUserVmRelease } = require('./macos-managed-release.cjs')

/** Check the signed executable for the running architecture before installation preparation or a fresh VM reservation. */
async function verifyMacUserVmProgram(coreRoot) {
  const original = build.inspectMacUserSandboxVm(coreRoot)
  const stamp = () => {
    const s = fs.lstatSync(original.program, { bigint: true })
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs]
  }
  const options = { env: { PATH: '/usr/bin:/bin', LANG: 'C' }, timeout: 5000, maxBuffer: 16384, encoding: 'utf8' }
  try {
    const before = stamp()
    const arch = { arm64: 'arm64', x64: 'x86_64' }[process.arch]
    if (!arch) throw Error()
    await execute('/usr/bin/codesign', ['--verify', '--strict', '--all-architectures', original.program], options)
    const { stdout } = await execute('/usr/bin/codesign', ['--display', '--architecture', arch,
      '--entitlements', '-', '--xml', original.program], options)
    const conversion = execute('/usr/bin/plutil', ['-extract', 'com\\.apple\\.security\\.virtualization', 'raw', '-expect', 'bool', '-n', '-o', '-', '--', '-'],
      options)
    const sent = finished(conversion.child.stdin)
    conversion.child.stdin.end(stdout)
    const [{ stdout: flag }] = await Promise.all([conversion, sent])
    const checked = build.inspectMacUserSandboxVm(coreRoot, original.sha256)
    if (flag !== 'true' || !isDeepStrictEqual(before, stamp()) || !isDeepStrictEqual(checked, original)) throw Error()
    return checked
  } catch {
    throw Object.assign(Error('私有虚拟机程序的签名或虚拟化权限无法核实。请使用原安装包修复执行保护。'), { code: 'CRABOT_NATIVE_PREPARATION' })
  }
}

module.exports = { verifyMacUserVmRelease, verifyMacUserVmProgram }
