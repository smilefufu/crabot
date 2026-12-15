// Fixed ordinary-account step in a guest first-boot job. Root owns the job and
// independently verifies its selected release and installation after this exits.
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { userInfo } from 'node:os'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const sourceRoot = '/opt/crabot-mac-guest/core'
const home = '/home/crabotwork'
const owner = 31001
const installRoot = path.join(home, '.crabot')
const dataDir = path.join(installRoot, 'data')
const fail = () => { throw new Error('Unverified guest installation') }

function owned(file, directory, mode) {
  const stat = fs.lstatSync(file)
  const rightType = directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1
  const rightMode = mode === undefined ? (stat.mode & 0o7022) === 0 : (stat.mode & 0o7777) === mode
  if (fs.realpathSync(file) !== file || stat.uid !== owner || stat.gid !== owner
    || !rightType || !rightMode) fail()
}

function assertGuest(operation) {
  const entry = path.join(sourceRoot, 'scripts/lib/macos-user-guest-installation.mjs')
  const node = path.join(sourceRoot, '.product-runtime/node/bin/node')
  if (process.platform !== 'linux' || (operation !== 'install' && operation !== 'verify')
    || process.argv.length !== 3 || process.argv[1] !== entry || fileURLToPath(import.meta.url) !== entry
    || process.execPath !== node || process.execArgv.length || process.env.HOME !== home
    || ['NODE_OPTIONS', 'NODE_PATH', 'WORKER_WORKSPACES_DIR'].some(key => process.env[key] !== undefined)
    || process.getuid() !== owner || process.geteuid() !== owner || process.getgid() !== owner
    || process.getegid() !== owner || process.getgroups().some(group => group !== owner)) fail()
  const account = userInfo()
  if (account.uid !== owner || account.gid !== owner || account.username !== 'crabotwork' || account.homedir !== home) fail()
  const status = fs.readFileSync('/proc/self/status', 'utf8')
  if (!['CapInh', 'CapPrm', 'CapEff', 'CapAmb'].every(key => new RegExp('^' + key + ':\\s+0+$', 'm').test(status))) fail()
  owned(home, true, 0o700)
}

async function digest(file) {
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

async function prepare(operation) {
  assertGuest(operation)
  const { verifyRootOwnedPath } = await import('./root-protected-path.mjs')
  verifyRootOwnedPath(process.execPath, false)
  verifyRootOwnedPath(process.argv[1], false)
  const originalLauncher = verifyRootOwnedPath(path.join(sourceRoot, 'bin/crabot'), false)
  const { readInstalledCoreRelease, verifyCoreRelease } = await import('./core-release.mjs')
  const source = await readInstalledCoreRelease(sourceRoot)
  const { installStandaloneCli, readStandaloneCliBinding } = await import('./standalone-cli-install.mjs')
  const core = path.join(installRoot, 'releases', source.inventory_sha256)
  const fresh = !fs.lstatSync(installRoot, { throwIfNoEntry: false })
  // The original Root job serializes this step before any guest work. Entry
  // existence, including a dangling link or a partial publication, forbids repair.
  if (fresh) {
    if (operation !== 'install') fail()
    const installed = await installStandaloneCli({ sourceRoot, installRoot, dataDir, scope: 'user', version: source.version })
    if (installed.id !== source.inventory_sha256 || installed.coreRoot !== core) fail()
  }
  const { default: location } = await import('./cli-location.cjs')
  const { default: files } = await import('./process-identity.cjs')
  const { WorkspaceCatalog } = await import('../../crabot-shared/dist/workspace-catalog.js')
  const launcher = path.join(installRoot, 'bin/crabot')
  const storage = path.join(dataDir, 'workspaces')
  const workspace = path.join(storage, 'default')
  for (const directory of [installRoot, dataDir, path.dirname(launcher), path.join(dataDir, 'workspace-control'), storage, workspace]) {
    owned(directory, true, 0o700)
  }
  owned(path.dirname(core), true)
  owned(core, true)
  for (const file of [path.join(installRoot, 'cli-installation.json'), path.join(installRoot, 'current-core'),
    path.join(dataDir, 'cli-managed.json'), path.join(dataDir, 'workspace-control/catalog.json')]) owned(file, false, 0o600)
  owned(launcher, false, 0o755)
  const metadata = location.readCliMetadata(installRoot)
  const selection = location.assertSelectedCli(core)
  if (selection?.scope !== 'user' || selection.root !== installRoot || selection.id !== source.inventory_sha256
    || !await readStandaloneCliBinding(dataDir, installRoot)
    || metadata.launcher_sha256 !== await digest(originalLauncher)
    || metadata.launcher_sha256 !== await digest(launcher)) fail()
  // selectCliPayload already checked every installed byte before publishing a
  // fresh selection. Existing installations must still match the whole inventory.
  const verifySelected = fresh ? readInstalledCoreRelease : verifyCoreRelease
  const selected = await verifySelected(core, { version: source.version })
  if (!isDeepStrictEqual(selected, source)) fail()
  const record = await new WorkspaceCatalog({ dataRoot: dataDir, files }).get('default')
  if (record.kind !== 'default' || record.source !== 'managed' || record.root !== workspace
    || location.readCliSelection(installRoot) !== source.inventory_sha256) fail()
  return source.inventory_sha256
}

try {
  const core_id = await prepare(process.argv[2])
  process.stdout.write(JSON.stringify({ core_id, prepared: true }) + '\n')
} catch {
  process.stderr.write('CRABOT_MAC_GUEST_INSTALLATION_UNVERIFIED\n')
  process.exitCode = 1
}
