import type { IncomingMessage } from 'node:http'
import type { TLSSocket } from 'node:tls'

/** Sensitive browser operations require the current Admin origin and a private transport. */
export function verifiedBrowserOrigin(request: IncomingMessage): string | undefined {
  const supplied = request.headers.origin
  if (!supplied) return
  try {
    const origin = new URL(supplied)
    if (origin.origin !== supplied || origin.host !== request.headers.host?.toLowerCase()) return
    const peer = request.socket.remoteAddress
    const loopback = peer === '::1' || peer === '127.0.0.1' || peer === '::ffff:127.0.0.1'
    const encrypted = (request.socket as TLSSocket).encrypted
    if (origin.protocol === 'https:' && (encrypted || loopback)) return origin.origin
    if (origin.protocol !== 'http:' || encrypted || !loopback || !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)) return
    return origin.origin
  } catch { return undefined }
}
