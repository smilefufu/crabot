// Uninstall-in-progress state of the simplified removal flow. While present it
// stops GUI, managed CLI and MM from starting business. It records only the
// installation identity: it is not a job, proof, or authority to execute,
// delete, select a version or recover data. The removal program removes the
// file itself when it finishes; reinstall clears it after programs are back.
import { promises as fs } from 'node:fs'
import path from 'node:path'
import installation from './desktop-installation.cjs'
import { privateJson } from './desktop-preparation-files.mjs'

const present = file => fs.lstat(file).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })

export async function writeDesktopRemovalPending(root) {
  const own = installation.readDesktopInstallation(root), file = path.join(own.root, '.desktop-removal.json')
  // A state left by an earlier attempt, in either format, is kept as is: the
  // removal continues from what is actually still on disk.
  if (await present(file)) return 'retained'
  await privateJson(file, { schema_version: 2, installation_id: own.record.installation_id })
  return 'written'
}

// Only the caller decides that the state may go: the removal program when it
// finishes, or a reinstall after the programs are complete again.
export async function clearDesktopRemovalPending(root) {
  const file = path.join(path.resolve(root), '.desktop-removal.json')
  await fs.unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error })
}
