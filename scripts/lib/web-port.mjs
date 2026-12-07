import net from 'node:net'

export const DEFAULT_WEB_PORT = 3000
export const DESKTOP_FALLBACK_WEB_PORTS = [
  18300, 18301, 18302, 18303, 18304,
  18305, 18306, 18307, 18308, 18309,
]

export function isLoopbackListenHost(host) {
  return !host || host === '127.0.0.1' || host === '::1' || host === 'localhost'
}

export function parseExplicitWebPort(raw) {
  if (raw === undefined || raw === null) return null
  const text = String(raw).trim()
  if (!text) return null
  if (!/^\d+$/.test(text)) {
    throw Object.assign(new Error('CRABOT_ADMIN_WEB_PORT 配置无效，请使用 1–65535 的整数端口。'), {
      code: 'CRABOT_PORT_INVALID',
    })
  }
  const port = Number(text)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw Object.assign(new Error('CRABOT_ADMIN_WEB_PORT 配置无效，请使用 1–65535 的整数端口。'), {
      code: 'CRABOT_PORT_INVALID',
    })
  }
  return port
}

export function portBusyError(port, reason) {
  const message = reason === 'EACCES'
    ? `本机端口 ${port} 无法绑定（可能被系统保留，如 Windows Hyper-V / WSL / Docker 排除端口段，或权限受限）。`
    : `本机端口 ${port} 已被占用。`
  return Object.assign(new Error(message), { code: 'CRABOT_PORT_BUSY', port, reason })
}

export function probeTcpListen(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const server = net.createServer()
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      resolve(result)
    }
    server.once('error', (error) => {
      finish({ ok: false, port, code: error?.code || 'UNKNOWN' })
    })
    server.once('listening', () => {
      const address = server.address()
      const actual = typeof address === 'object' && address ? address.port : port
      server.close(() => finish({ ok: true, port: actual }))
    })
    server.listen(port, host)
  })
}

export async function resolveWebPort({
  host = '127.0.0.1',
  explicitPort,
  defaultPort = DEFAULT_WEB_PORT,
  allowFallback = false,
  fallbackPorts = DESKTOP_FALLBACK_WEB_PORTS,
  probe = probeTcpListen,
} = {}) {
  const bindHost = host || '127.0.0.1'
  const explicit = parseExplicitWebPort(explicitPort)
  if (explicit !== null) {
    const res = await probe(explicit, bindHost)
    if (res.ok) return { port: res.port, fallback: false, explicit: true }
    throw portBusyError(explicit, res.code)
  }

  if (!Number.isInteger(defaultPort) || defaultPort < 1 || defaultPort > 65535) {
    throw Object.assign(new Error('默认端口配置无效，请使用 1–65535 的整数端口。'), {
      code: 'CRABOT_PORT_INVALID',
    })
  }

  const primary = await probe(defaultPort, bindHost)
  if (primary.ok) return { port: primary.port, fallback: false, explicit: false }

  if (!allowFallback || !isLoopbackListenHost(bindHost) || !['EADDRINUSE', 'EACCES'].includes(primary.code)) {
    throw portBusyError(defaultPort, primary.code)
  }

  for (const candidate of fallbackPorts) {
    if (candidate === defaultPort) continue
    const attempt = await probe(candidate, bindHost)
    if (attempt.ok) {
      return {
        port: attempt.port,
        fallback: true,
        explicit: false,
        skippedDefault: { port: defaultPort, code: primary.code },
      }
    }
  }

  const ephemeral = await probe(0, bindHost)
  if (ephemeral.ok && Number.isInteger(ephemeral.port) && ephemeral.port >= 1 && ephemeral.port <= 65535) {
    return {
      port: ephemeral.port,
      fallback: true,
      explicit: false,
      skippedDefault: { port: defaultPort, code: primary.code },
    }
  }

  throw portBusyError(defaultPort, primary.code)
}
