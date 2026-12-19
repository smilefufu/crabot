import type { Readable } from 'node:stream'
import { TextDecoder } from 'node:util'
import { EXECUTION_WORKLOAD_MAX_BODY_BYTES } from './execution-workload.js'

const utf8 = new TextDecoder('utf-8', { fatal: true })

export function decodeExecutionFrameBody(bytes: Buffer): unknown {
  if (bytes.length < 1 || bytes.length > EXECUTION_WORKLOAD_MAX_BODY_BYTES) throw new Error('INVALID_REQUEST')
  return JSON.parse(utf8.decode(bytes))
}

export function encodeExecutionFrame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value))
  if (body.length < 1 || body.length > EXECUTION_WORKLOAD_MAX_BODY_BYTES) throw new Error('INVALID_REQUEST')
  const header = Buffer.alloc(4)
  header.writeUInt32BE(body.length)
  return Buffer.concat([header, body])
}

/** Read one complete bounded frame at a time; consume no subsequent commands while the caller is busy. */
export async function* readExecutionFrames(input: Readable): AsyncGenerator<Buffer> {
  const frame = Buffer.alloc(EXECUTION_WORKLOAD_MAX_BODY_BYTES + 4)
  let filled = 0, length = 4
  for await (const value of input) {
    if (!Buffer.isBuffer(value)) throw new Error('INVALID_REQUEST')
    let offset = 0
    while (offset < value.length) {
      const count = Math.min(length - filled, value.length - offset)
      value.copy(frame, filled, offset, offset + count)
      offset += count
      filled += count
      if (filled !== length) continue
      if (length === 4) {
        const size = frame.readUInt32BE()
        if (size < 1 || size > EXECUTION_WORKLOAD_MAX_BODY_BYTES) throw new Error('INVALID_REQUEST')
        length += size
        continue
      }
      yield Buffer.from(frame.subarray(4, length))
      filled = 0
      length = 4
    }
  }
  if (filled) throw new Error('INVALID_REQUEST')
}
