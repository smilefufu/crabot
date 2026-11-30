// The service is already stopped and its UID owns the common lifecycle lock.
// A failed first-start migration retains the same durable fence used by updates.
import { verifyDataCompatibility, applyStartupMigrations } from './core-preparation.mjs'
import workspace from './workspace-maintenance.cjs'
import { verifyCoreRelease } from './core-release.mjs'
import { assertLocalMigrationData } from './maintenance-backup.mjs'
import { beginVersionMaintenance, bindVersionMaintenanceTarget, prepareScopedVersionMaintenance,
  markVersionMaintenanceInstalling, completeStoppedVersionMaintenance } from './version-maintenance.mjs'

export async function prepareSystemStartupData({ root, dataDir, env, onOutput, verifyRelease = verifyCoreRelease }) {
  const migrate = () => applyStartupMigrations(root, dataDir, env, () => {}, { onOutput })
  if (workspace.workspaceMaintenancePending(dataDir)) return migrate()
  const migrations = verifyDataCompatibility(root, dataDir)
  if (!migrations.length) {
    await migrate()
    return
  }
  await assertLocalMigrationData(dataDir, migrations, root)
  // The managed controller supplies a same-startup release check. Other
  // callers keep full release verification at each maintenance boundary.
  const release = await verifyRelease(root)
  const record = await beginVersionMaintenance(dataDir, root, release.version, release.version, { dataProtection: 'scoped', verifyRelease })
  await bindVersionMaintenanceTarget(dataDir, record.id, root, verifyRelease)
  await prepareScopedVersionMaintenance(dataDir, record.id, verifyRelease)
  await markVersionMaintenanceInstalling(dataDir, record.id, verifyRelease)
  await completeStoppedVersionMaintenance({ dataDir, root, id: record.id, verifyRelease,
    migrate, verifyComplete: () => {
      if (verifyDataCompatibility(root, dataDir).length) throw new Error('数据迁移尚未完成，维护记录和备份已保留。')
    } })
}
