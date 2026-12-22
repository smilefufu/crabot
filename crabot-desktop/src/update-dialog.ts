import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron'
import type { SupportedLocale } from 'crabot-client'
import { updateFailure, type UpdateFailure } from './update-package.js'
import { tDesktop } from './i18n.js'

export interface UpdateDownload { version: string; file: string; sha512: string; size: number }
export interface PairedUpdateDownload { readonly kind: 'paired'; readonly version: string }
export type UpdateCandidate = UpdateDownload | PairedUpdateDownload
export interface UpdateDriver {
  check(progress: (percent: number) => void): Promise<UpdateCandidate | null>
  install(update: UpdateCandidate): Promise<void>
  close?(): void
}
type UpdateState = { phase: 'idle' | 'checking' | 'current' } | { phase: 'error'; failure: UpdateFailure } | { phase: 'downloading'; percent: number }
  | { phase: 'downloaded' | 'installing'; update: UpdateCandidate }

// Native presentation only. Driver owns trusted downloads; the maintenance
// adapter owns the common lifecycle lock, shutdown, backup and recovery record.
export class UpdateDialog {
  private state: UpdateState = { phase: 'idle' }
  private checking?: Promise<void>
  private presenting?: Promise<boolean>
  private timer?: ReturnType<typeof setInterval>
  private closed = false
  constructor(private readonly options: {
    version: string
    driver: UpdateDriver | null
    configurationError?: boolean
    show: (options: MessageBoxOptions) => Promise<MessageBoxReturnValue>
    activity: () => Promise<'idle' | 'active' | 'unknown'>
    prepareInstall: (update: UpdateCandidate, install: () => Promise<void>) => Promise<void>
    getLocale?: () => SupportedLocale
  }) {}
  start() {
    if (!this.options.driver || this.closed) return
    void this.check()
    this.timer ??= setInterval(() => { void this.check() }, 6 * 60 * 60 * 1000)
    this.timer.unref?.()
  }
  private async check() {
    if (!this.options.driver || this.closed || ['downloaded', 'installing'].includes(this.state.phase)) return
    if (this.checking) return this.checking
    this.state = { phase: 'checking' }
    this.checking = (async () => {
      try {
        const update = await this.options.driver!.check(percent => {
          if (!this.closed && Number.isFinite(percent)) this.state = { phase: 'downloading', percent: Math.max(0, Math.min(100, percent)) }
        })
        if (!this.closed) this.state = update ? { phase: 'downloaded', update } : { phase: 'current' }
      } catch (error) { if (!this.closed) this.state = { phase: 'error', failure: updateFailure(error) } }
      finally { this.checking = undefined }
    })()
    return this.checking
  }
  open(): Promise<boolean> {
    if (this.closed) return Promise.resolve(false)
    this.presenting ??= this.present().finally(() => { this.presenting = undefined })
    return this.presenting
  }
  private async present(): Promise<boolean> {
    const t = (key: Parameters<typeof tDesktop>[1], params?: Record<string, string | number>) =>
      tDesktop(this.options.getLocale?.() ?? 'zh-CN', key, params)
    if (!this.options.driver) {
      await this.options.show({ type: 'info', title: t('update.title'),
        message: this.options.configurationError ? t('update.configInvalid') : t('update.disabled'),
        detail: this.options.configurationError ? t('update.configInvalidDetail') : t('update.disabledDetail'), buttons: [t('common.ok')] })
      return true
    }
    if (this.state.phase === 'idle') void this.check()
    const state = this.state
    const ready = state.phase === 'downloaded'
    const descriptions = { idle: t('update.checking'), checking: t('update.checking'), current: t('update.current'),
      error: t('update.error'),
      downloading: t('update.downloading'), downloaded: t('update.downloaded'),
      installing: t('update.installing') }
    const failures: Record<UpdateFailure, string> = {
      space: t('update.failureSpace'),
      integrity: t('update.failureIntegrity'),
      signature: t('update.failureSignature'),
      metadata: t('update.failureMetadata'),
      unavailable: descriptions.error,
    }
    const answer = await this.options.show({ type: ready ? 'question' : 'info', title: t('update.title'),
      message: ready ? t('update.availableMessage', { version: state.update.version }) : t('update.currentMessage', { version: this.options.version }),
      detail: (state.phase === 'error' ? failures[state.failure] : descriptions[state.phase]) + (state.phase === 'downloading' ? t('update.progress', { percent: Math.floor(state.percent) }) : ''),
      buttons: ready ? [t('common.later'), t('update.installAndRestart')] : [t('common.close'), t('update.checkNow')], defaultId: 0, cancelId: 0 })
    if (this.closed || answer.response !== 1) return true
    if (!ready) { void this.check(); return true }
    const activity = await this.options.activity().catch(() => 'unknown' as const)
    if (activity !== 'idle') {
      await this.options.show({ type: 'warning', title: t('update.deferredTitle'), message: activity === 'active' ? t('update.activeWork') : t('update.unknownWork'),
        detail: t('update.deferredDetail'), buttons: [t('common.ok')] })
      return true
    }
    this.state = { phase: 'installing', update: state.update }
    try { await this.options.prepareInstall(state.update, () => this.options.driver!.install(state.update)) }
    catch (error) {
      const failure = updateFailure(error)
      this.state = failure === 'integrity' || failure === 'signature' ? { phase: 'error', failure } : { phase: 'downloaded', update: state.update }
      await this.options.show({ type: 'error', title: t('update.failedTitle'), message: t('update.failedMessage'),
        detail: (failure === 'unavailable' ? '' : failures[failure] + '\n') + t('update.failedTail'), buttons: [t('common.ok')] })
    }
    return true
  }
  close() { this.closed = true; clearInterval(this.timer); this.options.driver?.close?.() }
}
