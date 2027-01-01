/**
 * 端口分配器
 *
 * 负责为模块分配可用端口，持久化端口分配信息
 */

import path from 'node:path'
import { readJsonDurable, writeFileDurable, type DurableReadCorruptionEvent } from 'crabot-shared'
import { type PortAllocation } from './types.js'

/**
 * 端口分配记录
 */
interface PortRecord {
  module_id: string
  port: number
  allocated_at: string
}

function isPortRecordList(value: unknown): value is PortRecord[] {
  return Array.isArray(value) && value.every((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false
    const record = item as Partial<PortRecord>
    return typeof record.module_id === 'string'
      && record.module_id.length > 0
      && typeof record.port === 'number'
      && Number.isInteger(record.port)
      && record.port > 0
      && typeof record.allocated_at === 'string'
  })
}

/**
 * 端口分配器
 */
export class PortAllocator {
  private readonly range: PortAllocation
  private readonly storagePath: string
  private readonly onStorageWarning?: (event: DurableReadCorruptionEvent) => void
  private readonly allocated: Map<string, number> = new Map() // module_id -> port
  private readonly usedPorts: Set<number> = new Set()
  private persistence: Promise<void> = Promise.resolve()

  constructor(
    range: PortAllocation,
    dataDir: string,
    options?: { onStorageWarning?: (event: DurableReadCorruptionEvent) => void },
  ) {
    this.range = range
    this.storagePath = path.join(dataDir, 'port-allocations.json')
    this.onStorageWarning = options?.onStorageWarning
  }

  /**
   * 初始化：从持久化存储加载端口分配
   */
  async initialize(): Promise<void> {
    try {
      const records = await readJsonDurable<PortRecord[]>(this.storagePath, {
        onCorrupt: 'quarantine',
        validate: isPortRecordList,
        onWarning: this.onStorageWarning,
      })
      if (!records) return

      for (const record of records) {
        this.allocated.set(record.module_id, record.port)
        this.usedPorts.add(record.port)
      }

      console.log(`[PortAllocator] Loaded ${records.length} port allocations`)
    } catch (error) {
      // 其他不可预期的 I/O 失败，记录告警并从空开始
      console.warn('[PortAllocator] Failed to load port allocations:', error)
    }
  }

  /**
   * 为模块分配端口
   */
  allocate(moduleId: string): number {
    // 如果已经分配过，返回之前的端口
    const existing = this.allocated.get(moduleId)
    if (existing !== undefined) {
      return existing
    }

    // 寻找可用端口
    for (let port = this.range.range_start; port <= this.range.range_end; port++) {
      if (!this.usedPorts.has(port)) {
        this.allocated.set(moduleId, port)
        this.usedPorts.add(port)
        this.persist().catch(console.error)
        return port
      }
    }

    throw new Error('Port range exhausted')
  }

  /**
   * 获取模块已分配的端口
   */
  get(moduleId: string): number | undefined {
    return this.allocated.get(moduleId)
  }

  /**
   * 释放模块的端口
   */
  release(moduleId: string): void {
    const port = this.allocated.get(moduleId)
    if (port !== undefined) {
      this.allocated.delete(moduleId)
      this.usedPorts.delete(port)
      this.persist().catch(console.error)
    }
  }

  /** Wait for already queued writes before the MM reports shutdown complete. */
  async flush(): Promise<void> { await this.persistence }

  /**
   * 持久化端口分配
   */
  private persist(): Promise<void> {
    const records: PortRecord[] = []
    for (const [moduleId, port] of this.allocated) {
      records.push({
        module_id: moduleId,
        port,
        allocated_at: new Date().toISOString(),
      })
    }

    const content = JSON.stringify(records, null, 2)
    const operation = this.persistence.then(() => writeFileDurable(this.storagePath, content))
    // Preserve allocation order without letting one failed write poison later saves.
    this.persistence = operation.catch(() => {})
    return operation
  }
}
