// Single-use personal Worker bootstrap. tmux sees only this program, a local address and the Agent's birth.
const fs = require('node:fs')
const path = require('node:path')
const identity = require('./process-identity.cjs')
const { listenLocalAuth, connectLocalAuth } = require('./local-auth-transport.cjs')
const limit = 256 * 1024
const timeout = 5000
const denied = () => new Error('无法核实本次工具启动和连接交接，未重试。')

function program(file, executable = true) {
  if (!path.isAbsolute(file)) throw denied()
  const actual = fs.realpathSync(file)
  const stat = fs.statSync(actual, { bigint: true })
  if (!stat.isFile() || (executable && !(stat.mode & 0o111n)) || (stat.mode & 0o022n)) throw denied()
  return JSON.stringify([actual, ...[stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].map(String)])
}

async function prepare(address, argv) {
  if (process.platform === 'win32' || typeof process.execve !== 'function' || !argv?.length) throw denied()
  const self = identity.inspectProcess(process.pid)
  const executable = program(argv[0])
  const helper = program(__filename, false), runtime = program(self.executable)
  let release, settle, claimed = false, closed = false, timer
  const ready = new Promise(resolve => { release = resolve })
  const received = new Promise(resolve => { settle = resolve })
  const listener = await listenLocalAuth(address, (socket, peer) => {
    if (peer.pid === self.pid || peer.owner !== self.owner || peer.executable !== self.executable) return socket.destroy()
    void ready.then(async request => {
      if (closed || claimed || !request || peer.pid !== request.pane_pid || peer.parent !== request.server_pid) return socket.destroy()
      claimed = true
      socket.once('close', () => settle(false))
      const original = await request.verify()
      if (closed || socket.destroyed || !identity.sameProcess(original, peer)
          || !identity.sameProcess(peer, identity.inspectProcess(peer.pid)) || program(argv[0]) !== executable
          || program(__filename, false) !== helper || program(self.executable) !== runtime) throw denied()
      const data = Buffer.from(JSON.stringify({ executable, argv, env: request.env }) + '\n')
      if (data.length > limit) throw denied()
      socket.once('data', ack => settle(ack.length === 1 && ack[0] === 1))
      socket.write(data, () => data.fill(0))
    }).catch(() => { socket.destroy(); settle(false) })
  }, () => settle(false))
  return {
    command: ['/usr/bin/env', '-i', process.execPath, __filename, address, String(self.pid), self.started],
    async handoff(carrier, env, verify) {
      if (!release || closed) throw denied()
      timer = setTimeout(() => settle(false), timeout)
      release({ pane_pid: carrier.pane_pid, server_pid: carrier.server_pid, env, verify })
      release = undefined
      if (!await received) throw denied()
    },
    async close() {
      if (closed) return
      closed = true
      clearTimeout(timer)
      release?.(null)
      settle(false)
      await listener.close()
    },
  }
}

async function launch() {
  const [address, agent, started] = process.argv.slice(2)
  const self = identity.inspectProcess(process.pid)
  const { socket, peer } = await connectLocalAuth(address)
  try {
    if (String(peer.pid) !== agent || peer.started !== started || self.owner !== peer.owner
      || self.executable !== peer.executable || !identity.sameProcess(peer, identity.inspectProcess(peer.pid))) throw denied()
    let line = ''
    socket.setEncoding('utf8')
    const request = await new Promise((resolve, reject) => {
      socket.once('close', () => reject(denied()))
      socket.on('data', text => {
        line += text
        if (line.length > limit) reject(denied())
        else if (line.includes('\n')) resolve(line)
      })
    })
    const { argv, executable, env } = JSON.parse(request)
    if (program(argv[0]) !== executable || !identity.sameProcess(peer, identity.inspectProcess(peer.pid))) throw denied()
    await new Promise(resolve => socket.end(Buffer.from([1]), resolve))
    socket.destroy()
    if (program(argv[0]) !== executable) throw denied()
    process.execve(argv[0], argv, env)
  } finally {
    socket.destroy()
  }
}

if (require.main === module) {
  const timer = setTimeout(() => process.exit(1), timeout)
  launch().catch(() => { clearTimeout(timer); process.exitCode = 1 })
} else {
  module.exports = { prepare }
}
