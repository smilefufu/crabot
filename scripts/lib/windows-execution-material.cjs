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

async function readProgram({ file, entry }, signal) {
  signal.throwIfAborted()
  if (entry?.type !== 'file' || !Number.isSafeInteger(entry.size) || entry.size < 1 || entry.size > 512 * 1024 ** 2
    || !/^[a-f0-9]{64}$/.test(entry.sha256) || await fs.realpath(file) !== file) invalid()
  const info = await fs.lstat(file)
  if (!info.isFile() || info.nlink !== 1 || info.size !== entry.size || await digest(file, entry.size, signal) !== entry.sha256) invalid()
  return Object.freeze({ path: file, sha256: entry.sha256 })
}

async function installedPrograms(coreRoot, id) {
  const { readInstalledCoreInventory } = require('./core-release.mjs')
  const { windowsMxcImage } = require('../desktop/windows-mxc-payload.mjs')
  const { metadata, files } = await readInstalledCoreInventory(coreRoot)
  const expected = files[windowsMxcImage.relative]
  if (metadata.inventory_sha256 !== id || expected?.size !== windowsMxcImage.size || expected.sha256 !== windowsMxcImage.sha256) invalid()
  const member = relative => ({ file: path.join(coreRoot, relative), entry: files[relative] })
  return {
    executable: member(windowsMxcImage.relative),
    launcher: member('bin/crabot.exe'),
    node: member('.product-runtime/node/node.exe'),
    npxCli: member('.product-runtime/node/node_modules/npm/bin/npx-cli.js'),
    lspServer: member('crabot-mcp-tools/dist/lsp/main.js'),
    git: member('.product-runtime/git/cmd/git.exe'),
    bash: member('.product-runtime/git/bin/bash.exe'),
  }
}

// A release selector is not authority. The original managed Core and its installation
// must both still own this data directory. This check cannot qualify a workload.
async function readWindowsWorkInstallation({ coreRoot, dataDir, installation, generation }) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || !generation || !installation?.selected) invalid()
  const native = require('./process-identity.cjs')
  const { requireExistingDataRoot } = require('./desktop-management.cjs')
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
    assertCurrent()
  }

  function assertCurrent() {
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
  const programs = await installedPrograms(coreRoot, id)
  const executable = await readProgram(programs.executable, signal)
  const launcher = await readProgram(programs.launcher, signal)

  // A missing optional tool must not disable independent work.
  async function readTools(kind, signal) {
    await requireCurrent(signal)
    let tools
    if (kind === 'lsp') {
      tools = {
        node: await readProgram(programs.node, signal),
        lspServer: await readProgram(programs.lspServer, signal),
      }
      await readProgram(programs.npxCli, signal)
    } else if (kind === 'git') tools = { git: await readProgram(programs.git, signal) }
    else if (kind === 'bash') tools = { bash: await readProgram(programs.bash, signal) }
    else invalid()
    await requireCurrent(signal)
    return Object.freeze(tools)
  }
  await requireCurrent(signal)
  const recoverOriginals = scope === 'desktop' ? async () => {
    assertCurrent()
    const { recoverDesktopWorkAccount } = require('./windows-work-registration.cjs')
    return recoverDesktopWorkAccount({ install_root: root, data_dir: dataDir, owner: self.owner,
      installation_id: record.installation_id, assertCurrent }, generation)
  } : undefined
  return Object.freeze({ executable, launcher, readTools, requireCurrent, recoverOriginals })
}

module.exports = { readWindowsWorkInstallation }
