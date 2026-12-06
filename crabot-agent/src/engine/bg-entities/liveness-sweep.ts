/**
 * 运行期 shell 存活巡检：注册表里 status=running 但 OS 进程已退出的 shell，
 * 在退出事件丢失或终态写入持续失败时由本巡检收口，并复用既有退出通知路径。
 *
 * 启动对账（recoverPersistent）仍是最终兜底；本巡检只覆盖进程运行期间。
 */

import type { BgEntityRegistry } from './registry'
import type { BgShellRegistryRecord } from './types'

export interface DeadShellInfo {
  readonly entity_id: string
  readonly command: string
  readonly status: 'completed' | 'failed' | 'killed'
  readonly exit_code: number
  readonly spawned_by_task_id: string
  readonly owner_friend_id?: string
  readonly worker_id?: string
  readonly terminated_reason?: string
}

const DEFAULT_INTERVAL_MS = 300_000

export class ShellLivenessSweep {
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(
    private readonly registry: Pick<BgEntityRegistry, 'list' | 'reapShellIfDead' | 'get'>,
    private readonly onDeadShell: (info: DeadShellInfo) => void,
    private readonly intervalMs: number = DEFAULT_INTERVAL_MS,
  ) {}

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.poll()
    }, this.intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /** 巡检一轮；已终态或仍存活的记录由 reapShellIfDead 返回 null，不重复通知。 */
  async poll(): Promise<void> {
    let shells: BgShellRegistryRecord[]
    try {
      shells = (await this.registry.list({ type: 'shell', status: ['running'] })) as BgShellRegistryRecord[]
    } catch (error) {
      console.error('[ShellLivenessSweep] list running shells failed:', error)
      return
    }

    for (const rec of shells) {
      try {
        const reaped = await this.registry.reapShellIfDead(rec)
        if (!reaped) continue
        const latest = await this.registry.get(rec.entity_id).catch(() => null)
        const terminatedReason = latest?.type === 'shell' ? latest.terminated_reason : rec.terminated_reason
        try {
          this.onDeadShell({
            entity_id: rec.entity_id,
            command: rec.command,
            status: reaped.status,
            exit_code: reaped.exit_code,
            spawned_by_task_id: rec.spawned_by_task_id,
            ...(rec.owner.friend_id ? { owner_friend_id: rec.owner.friend_id } : {}),
            ...(rec.owner.worker_id ? { worker_id: rec.owner.worker_id } : {}),
            ...(terminatedReason ? { terminated_reason: terminatedReason } : {}),
          })
        } catch (error) {
          console.error(`[ShellLivenessSweep] dead shell notification failed for ${rec.entity_id}:`, error)
        }
      } catch (error) {
        console.error(`[ShellLivenessSweep] reap failed for ${rec.entity_id}:`, error)
      }
    }
  }
}
