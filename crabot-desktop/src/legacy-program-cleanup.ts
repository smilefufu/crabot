import type { dialog as ElectronDialog } from 'electron'
import type { SupportedLocale } from 'crabot-client'
import { tDesktop } from './i18n.js'
interface Preview { relative: string; bytes: number }
interface Retained { relative: string; reason: string }
interface Cleanup { preview: Preview[]; retained: Retained[]; removeConfirmed(): Promise<{ removed: string[]; retained: Retained[] }> }
/** Main-process human confirmation; the renderer cannot supply deletion paths. */
export async function showLegacyProgramCleanup(root: string, dialog: Pick<typeof ElectronDialog, 'showMessageBox'>,
  load = async () => import(new URL('./bootstrap/scripts/lib/desktop-legacy-cleanup.mjs', import.meta.url).href) as Promise<{ legacyProgramCleanup(root: string): Promise<Cleanup> }>,
  locale: SupportedLocale = 'zh-CN'): Promise<void> {
  const t = (key: Parameters<typeof tDesktop>[1], params?: Record<string, string | number>) => tDesktop(locale, key, params)
  try {
    const cleanup = await (await load()).legacyProgramCleanup(root)
    const list = (items: Retained[]) => items.map(item => t('legacy.reasonItem', { relative: item.relative, reason: item.reason })).join('\n')
    if (!cleanup.preview.length) {
      await dialog.showMessageBox({ type: 'info', title: t('legacy.title'), message: t('legacy.none'), detail: list(cleanup.retained), buttons: [t('common.close')] })
      return
    }
    const bytes = cleanup.preview.reduce((sum, item) => sum + item.bytes, 0)
    const answer = await dialog.showMessageBox({ type: 'question', title: t('legacy.title'), message: t('legacy.confirmMessage', { size: (bytes / 1024 / 1024).toFixed(1) }),
      detail: cleanup.preview.map(item => t('legacy.sizeItem', { relative: item.relative, size: (item.bytes / 1024 / 1024).toFixed(1) })).join('\n')
        + t('legacy.confirmKeep')
        + (cleanup.retained.length ? t('legacy.retainedHeader') + list(cleanup.retained) : ''), buttons: [t('common.cancel'), t('legacy.confirmButton')], defaultId: 0, cancelId: 0 })
    if (answer.response !== 1) return
    const result = await cleanup.removeConfirmed()
    await dialog.showMessageBox({ type: 'info', title: t('legacy.resultTitle'), message: t('legacy.resultMessage', { count: result.removed.length }),
      detail: result.retained.length ? t('legacy.resultRetained') + list(result.retained) : t('legacy.resultUnchanged'), buttons: [t('common.close')] })
  } catch (error) {
    await dialog.showMessageBox({ type: 'error', title: t('legacy.failedTitle'), message: error instanceof Error ? error.message : String(error), buttons: [t('common.close')] })
  }
}
