'use strict'
const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { assertSelectedCli } = require('./cli-location.cjs')
const { readInstanceRuntime } = require('./instance-runtime-record.cjs')
const { digest } = require('./windows-execution-owner.cjs')

function invalid() {
  throw Object.assign(new Error('Windows 执行保护无法核对原安装、运行身份或随包程序，请检查安装后重试。'), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })
}

// A release selector is not authority. The original managed Core and its installation
// must both still own this data directory. This check cannot qualify a workload.
async function readWindowsWorkInstallation({ coreRoot, dataDir, installation, generation }) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || !generation || !installation?.selected) invalid()
  const native = require('./process-identity.cjs')
  const { requireExistingDataRoot } = require('./desktop-management.cjs')
  const { readInstalledCoreInventory } = require('./core-release.mjs')
  const { windowsMxcImage } = require('../desktop/windows-mxc-payload.mjs')
  const { root, scope, id, record } = installation
  const self = native.inspectProcess(process.pid)
  const instance = createHash('sha256').update(self.owner + '\0' + dataDir).digest('hex')
  const coreId = native.inspectDirectoryFileId(coreRoot), dataId = native.inspectDirectoryFileId(dataDir)
  if (!coreId || !dataId || !['user', 'desktop'].includes(scope) || installation.coreRoot !== coreRoot) invalid()

  async function requireCurrent(signal) {
    signal.throwIfAborted()
    if (scope === 'user') {
      const { readStandaloneCliBinding } = await import('./standalone-cli-install.mjs')
      if (!(await readStandaloneCliBinding(dataDir, root))) invalid()
    }
    signal.throwIfAborted()
    const selected = assertSelectedCli(coreRoot), runtime = readInstanceRuntime(dataDir)
    if (!selected || selected.scope !== scope || selected.root !== root || selected.id !== id || selected.coreRoot !== coreRoot) invalid()
    if (native.isWindowsExecutionStandardUser() !== true || native.isOwnedDirectory(root) !== true
      || requireExistingDataRoot(dataDir) !== dataDir || native.inspectDirectoryFileId(dataDir) !== dataId
      || native.inspectDirectoryFileId(coreRoot) !== coreId) invalid()
    if (runtime?.control_transport !== 'pipe' || runtime.generation !== generation || runtime.instance_id !== instance
      || runtime.install_root !== coreRoot || runtime.controller.owner !== self.owner
      || !native.sameProcess(runtime.mm, self) || !native.sameProcess(self, native.inspectProcess(process.pid))) invalid()
    if (scope === 'desktop' && (selected.dataDir !== dataDir || selected.record.owner !== self.owner
      || !record?.installation_id || selected.record.installation_id !== record.installation_id)) invalid()
  }

  const signal = new AbortController().signal
  await requireCurrent(signal)
  const { metadata, files } = await readInstalledCoreInventory(coreRoot)
  if (metadata.inventory_sha256 !== id) invalid()
  async function original(relative) {
    const entry = files[relative], file = path.join(coreRoot, relative)
    if (entry?.type !== 'file' || !Number.isSafeInteger(entry.size) || entry.size < 1 || entry.size > 512 * 1024 ** 2
      || !/^[a-f0-9]{64}$/.test(entry.sha256) || await fs.realpath(file) !== file) invalid()
    const info = await fs.lstat(file)
    if (!info.isFile() || info.nlink !== 1 || info.size !== entry.size || await digest(file, entry.size, signal) !== entry.sha256) invalid()
    return Object.freeze({ path: file, sha256: entry.sha256 })
  }
  const expected = files[windowsMxcImage.relative]
  if (expected?.size !== windowsMxcImage.size || expected.sha256 !== windowsMxcImage.sha256) invalid()
  const programs = {
    executable: await original(windowsMxcImage.relative),
    launcher: await original('bin/crabot.exe'),
    node: await original('.product-runtime/node/node.exe'),
    gitServer: await original('crabot-mcp-tools/dist/git/main.js'),
    git: await original('.product-runtime/git/cmd/git.exe'),
    bash: await original('.product-runtime/git/bin/bash.exe'),
  }
  await requireCurrent(signal)
  return Object.freeze({ ...programs, requireCurrent })
}

module.exports = { readWindowsWorkInstallation }
