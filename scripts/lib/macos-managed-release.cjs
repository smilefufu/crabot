const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const execute = promisify(execFile)

// Loaded by the CommonJS Core and by installation preparation. Keep the async ESM installer graph out of require().
async function verifySelectedMacRelease({ coreRoot, dataDir, installRoot, scope }) {
  if (scope === 'desktop') {
    await execute('/usr/bin/codesign', ['--verify', '--strict', '--all-architectures',
      '-R=identifier "com.crabot.desktop" and anchor apple generic', installRoot],
    { env: { PATH: '/usr/bin:/bin', LANG: 'C' }, timeout: 30000, maxBuffer: 8192 })
  } else if (scope === 'user') {
    const { readStandaloneCliBinding } = await import('./standalone-cli-install.mjs')
    if (!await readStandaloneCliBinding(dataDir, installRoot)) throw Error('Unverified original CLI data binding')
  } else throw Error('Unverified macOS user installation')
  const { verifyCoreRelease } = await import('./core-release.mjs')
  return verifyCoreRelease(coreRoot)
}

module.exports = { verifySelectedMacRelease }
