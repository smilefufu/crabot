// The service is already stopped and its UID owns the common lifecycle lock.
// A failed first-start migration retains the same durable fence used by updates.
import { verifyDataCompatibility, applyStartupMigrations } from './core-preparation.mjs'
import workspace from './workspace-maintenance.cjs'
import { verifyCoreRelease } from './core-release.mjs'
import { assertLocalMigrationData } from './maintenance-backup.mjs'
import { beginVersionMaintenance, bindVersionMaintenanceTarget, prepareScopedVersionMaintenance,
  markVersionMaintenanceInstalling, completeStoppedVersionMaintenance } from './version-maintenance.mjs'

export async function prepareSystemStartupData({ root, dataDir, env, onOutput }) {
  const migrate = () => applyStartupMigrations(root, dataDir, env, () => {}, { onOutput })
  if (workspace.workspaceMaintenancePending(dataDir)) return migrate()
  const migrations = verifyDataCompatibility(root, dataDir)
  if (!migrations.length) {
    await migrate()
    return
  }
  await assertLocalMigrationData(dataDir, migrations, root)
  const release = await verifyCoreRelease(root)
  const record = await beginVersionMaintenance(dataDir, root, release.version, undefined, { dataProtection: 'scoped' })
  await bindVersionMaintenanceTarget(dataDir, record.id, root)
  await prepareScopedVersionMaintenance(dataDir, record.id)
  await markVersionMaintenanceInstalling(dataDir, record.id)
  await completeStoppedVersionMaintenance({ dataDir, root, id: record.id,
    migrate, verifyComplete: () => {
      if (verifyDataCompatibility(root, dataDir).length) throw new Error('数据迁移尚未完成，维护记录和备份已保留。')
    } })
}
