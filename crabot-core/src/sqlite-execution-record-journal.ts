import type { ExecutionPlatformRecordMap } from './execution-platform-state-types.js'
import type { ExecutionPlatformState, ExecutionPlatformStateChange } from './execution-platform-state.js'

type Kind = 'core' | 'work_dispatch' | 'control_dispatch' | 'pool_control_dispatch'

/** Structural journal for fixed Core/helper records; no implicit record creation on recovery. */
export class SqliteExecutionRecordJournal<K extends Kind> {
  readonly initial: ExecutionPlatformRecordMap[K]
  private current: ExecutionPlatformRecordMap[K]

  constructor(private readonly store: ExecutionPlatformState, private readonly kind: K, private readonly key: string) {
    const initial = store.read(kind, key)
    if (!initial) throw new Error('Original execution state record is missing')
    this.initial = structuredClone(initial);this.current = initial
  }

  write(value: ExecutionPlatformRecordMap[K]): void {
    this.store.commit([{ kind: this.kind, key: this.key, before: this.current, after: value } as ExecutionPlatformStateChange])
    this.current = structuredClone(value)
  }
}
