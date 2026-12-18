import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import { endianness } from 'node:os'
import type { WorkerProcessIdentity } from 'crabot-shared'
import { LinuxExecutionManagementNetwork, assertInstalledEngineMountView } from './execution-linux-network.js'

vi.mock('node:os', () => ({ endianness: vi.fn(() => 'LE') }))
afterEach(() => { vi.restoreAllMocks() })
const header = 'sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n'
const row = (address = '0100007F', state = '0A', inode = '900', port = 18011) => '0: ' + address + ':' + port.toString(16).toUpperCase().padStart(4, '0')
  + ' ' + '0'.repeat(address.length) + ':0000 ' + state + ' 00000000:00000000 00:00000000 00000000 0 0 ' + inode + ' 1\n'
function fixture(system = false) {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');vi.spyOn(process, 'getuid').mockReturnValue(0);vi.spyOn(process, 'geteuid').mockReturnValue(0)
  vi.mocked(endianness).mockReturnValue('LE')
  const make = (pid: number, owner = '0'): WorkerProcessIdentity => ({ pid, parent: 1, owner, started: 'original-' + pid, executable: '/fixed/program-' + pid })
  const control = make(process.pid), anchor = make(1100), engine = make(1101), server = make(1102), uplink = make(1103, '62003')
  const enginePid=engine.pid
  const peers = new Map([control, anchor, engine, server, uplink].map(p => [p.pid, { ...p }]))
  const namespaces = new Map<string, { dev: bigint; ino: bigint }>()
  for (const pid of [1, ...peers.keys()]) for (const kind of ['net', 'mnt']) {
    namespaces.set(pid + '/' + kind, { dev: 4n, ino: kind === 'mnt' ? 20n : pid === 1 || pid === uplink.pid ? 30n : 40n })
  }
  const status = new Map([['Uid', '62003\t62003\t62003\t62003'], ['Gid', '62003\t62003\t62003\t62003'], ['Groups', ''],
    ['NoNewPrivs', '1'], ['Seccomp', '2'], ...['CapEff', 'CapPrm', 'CapInh', 'CapBnd', 'CapAmb'].map(k => [k, '0000000000000000'])] as [string, string][])
  const files = new Map([['/proc/self/net/tcp', header + row()], ['/proc/self/net/tcp6', header]])
  const engineStatus=new Map([['Uid','0\t0\t0\t0'],['NoNewPrivs','1'],
    ...['CapEff','CapPrm','CapInh','CapBnd','CapAmb'].map(key=>[key,'000001fdffffffff'])] as [string,string][])
  files.set('/proc/'+engine.pid+'/attr/current','unconfined')
  const links = new Map([['0', '/dev/null'], ['1', 'socket:[901]'], ['7', 'socket:[900]']])
  const args = [uplink.executable, '--netns-type=tapfd', '--disable-host-loopback', '--enable-seccomp', '8']
  const native = { inspectProcess: vi.fn((pid: number) => peers.get(pid) ?? null), inspectProcessArguments: vi.fn(() => [...args]) }
  const assertOwner = vi.fn(), descriptors = new Map<number, { ns?: { dev: bigint; ino: bigint }; bytes?: Buffer; offset: number }>()
  let next = 10, procMagic = 0x9fa0n, namespaceMagic = 0x6e736673n, closedDirectories = 0
  vi.spyOn(fs, 'statfsSync').mockImplementation(((file: fs.PathLike) => {
    const fd = /^\/proc\/self\/fd\/(\d+)$/.exec(String(file))
    return { type: fd && descriptors.get(Number(fd[1]))?.ns ? namespaceMagic : procMagic }
  }) as typeof fs.statfsSync)
  vi.spyOn(fs, 'openSync').mockImplementation(file => {
    const name = String(file), match = /^\/proc\/(\d+)\/ns\/(net|mnt)$/.exec(name), fd = next++
    if (match) {
      const ns = namespaces.get(match[1] + '/' + match[2]);if (!ns) throw new Error('namespace unavailable')
      descriptors.set(fd, { ns: { ...ns }, offset: 0 });return fd
    }
    const values=name==='/proc/'+uplink.pid+'/status'?status:name==='/proc/'+enginePid+'/status'?engineStatus:null
    const content=values?[...values].map(([k,v])=>k+':\t'+v).join('\n'):files.get(name)
    if (content === undefined) throw Object.assign(new Error('fixture observation unavailable'), { code: 'ENOENT' })
    descriptors.set(fd, { bytes: Buffer.from(content), offset: 0 });return fd
  })
  vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number) => ({ isFile: () => true, ...descriptors.get(fd)!.ns })) as typeof fs.fstatSync)
  vi.spyOn(fs, 'readSync').mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number) => {
    const d = descriptors.get(fd)!, count = Math.min(length, d.bytes!.length - d.offset)
    d.bytes!.copy(buffer, offset, d.offset, d.offset + count);d.offset += count;return count
  }) as typeof fs.readSync)
  vi.spyOn(fs, 'closeSync').mockImplementation(fd => { expect(descriptors.delete(fd)).toBe(true) })
  vi.spyOn(fs, 'opendirSync').mockImplementation(() => {
    const entries = [...links.keys()];let index = 0
    return { readSync: () => index < entries.length ? { name: entries[index++] } : null, closeSync: () => { closedDirectories++ } } as fs.Dir
  })
  vi.spyOn(fs, 'readlinkSync').mockImplementation(file => links.get(String(file).split('/').pop()!)!)
  const currentEngine = vi.fn((): WorkerProcessIdentity | null => ({ ...engine }))
  if (system) vi.spyOn(fs, 'lstatSync').mockReturnValue({
    isDirectory: () => true, uid: 0n, gid: 0n, mode: 0o40755n, dev: 1n, ino: 99n,
  } as any)
  const network = new LinuxExecutionManagementNetwork(native, control, anchor, assertOwner, system ? currentEngine : undefined)
  return { network, control, anchor, engine, server, uplink, peers, namespaces, files, links, args, status, engineStatus, native, assertOwner, descriptors, currentEngine,
    closedDirectories: () => closedDirectories, badProc: () => { procMagic = 1n }, badNs: () => { namespaceMagic = 1n } }
}

describe('Root management network observations', () => {
  it('checks each generation against its own view and rechecks the original service while pinned', () => {
    const f = fixture(true), pid = f.engine.pid
    const current = vi.fn()
    assertInstalledEngineMountView(pid, false, current)
    expect(() => assertInstalledEngineMountView(pid, true, current)).toThrow()
    f.namespaces.set(pid + '/mnt', { dev: 4n, ino: 99n })
    expect(() => assertInstalledEngineMountView(pid, false, current)).toThrow()
    const base = '11 2 8:1 / / rw shared:1 - ext4 /dev/root rw'
    f.files.set('/proc/self/mountinfo', base)
    f.files.set('/proc/' + pid + '/mountinfo', base.replace('shared:1', 'shared:8 master:1'))
    assertInstalledEngineMountView(pid, true, current)
    expect(current).toHaveBeenCalled()
    expect(() => assertInstalledEngineMountView(pid, true, () => {
      if ([...f.descriptors.values()].some(d => d.ns?.ino === 99n)) f.namespaces.set(pid + '/mnt', { dev: 4n, ino: 100n })
    })).toThrow()
    expect(f.descriptors.size).toBe(0)
  })
  it('requires a separate system engine mount view while keeping the server in the original host view', () => {
    const f = fixture(true)
    expect(f.network.verifyBackend(f.engine, f.server, 18011)).toBe(false)
    expect(f.network.lastFailure).toBe('MOUNT_VIEW')
    f.namespaces.set(f.engine.pid + '/mnt', { dev: 4n, ino: 99n })
    expect(f.network.verifyBackend(f.engine, f.server, 18011)).toBe(true)
    f.namespaces.set(f.server.pid + '/mnt', { dev: 4n, ino: 99n })
    expect(f.network.verifyBackend(f.engine, f.server, 18011)).toBe(false)
    f.namespaces.set(f.server.pid + '/mnt', { dev: 4n, ino: 20n })
    f.namespaces.set(f.engine.pid + '/mnt', { dev: 4n, ino: 98n })
    expect(f.network.verifyBackend(f.engine, f.server, 18011)).toBe(false)
    expect(f.network.verifyControl()).toBe(true)
    expect(f.descriptors.size).toBe(0)
  })
  it.each(['process', 'mount', 'authority', 'read'] as const)('pins the original view and rejects changed %s during a storage check', fault => {
    const f = fixture(true)
    f.namespaces.set(f.engine.pid + '/mnt', { dev: 4n, ino: 99n })
    expect(f.network.verifyBackend(f.engine, f.server, 18011)).toBe(true)
    let checked = false
    expect(() => f.network.observeEngineMounts(pid => {
      checked = pid === f.engine.pid && [...f.descriptors.values()].some(d => d.ns?.ino === 99n)
      if (fault === 'mount') f.namespaces.set(pid + '/mnt', { dev: 4n, ino: 98n })
      if (fault === 'process') f.peers.get(pid)!.started = 'replacement'
      if (fault === 'authority') f.currentEngine.mockReturnValue(null)
      if (fault === 'read') throw Error('incomplete view')
    })).toThrow()
    expect(checked).toBe(true)
    expect(f.descriptors.size).toBe(0)
  })
  it('does not use caller-supplied engine identity or allow personal mode to use this inspection', () => {
    const f = fixture(true), read = vi.fn()
    f.namespaces.set(f.engine.pid + '/mnt', { dev: 4n, ino: 99n })
    f.currentEngine.mockReturnValue(null)
    expect(f.network.verifyBackend(f.engine, f.server, 18011)).toBe(false)
    expect(() => f.network.observeEngineMounts(read)).toThrow()
    expect(read).not.toHaveBeenCalled()
    expect(f.descriptors.size).toBe(0)
  })
  it('leaves the host engine mount contract unchanged in user mode', () => {
    const f = fixture()
    expect(() => f.network.observeEngineMounts(vi.fn())).toThrow()
    f.namespaces.set(f.engine.pid + '/mnt', { dev: 4n, ino: 99n })
    expect(f.network.verifyBackend(f.engine, f.server, 18011)).toBe(false)
  })
  it('requires Linux Root and the current original process before observation', () => {
    const f = fixture();vi.spyOn(process, 'getuid').mockReturnValue(62001)
    expect(() => new LinuxExecutionManagementNetwork(f.native, f.control, f.anchor, f.assertOwner)).toThrow('NOT_READY')
    expect(f.descriptors.size).toBe(0)
  })
  it('checks the original control/anchor, shared host mount view and actual server socket ownership', () => {
    const f = fixture()
    expect(f.network.verifyControl()).toBe(true);expect(f.network.verifyBackend(f.engine, f.server, 18011)).toBe(true)
    expect(f.network.verifyUplink(f.uplink, 62003, 62003)).toBe(true)
    expect(f.network.lastFailure).toBeNull();expect(f.descriptors.size).toBe(0);expect(f.closedDirectories()).toBe(2)
  })
  it.each(['control', 'anchor'])('rejects changed %s generation without trusting a reused PID', which => {
    const f = fixture(), p = which === 'control' ? f.control : f.anchor
    f.peers.set(p.pid, { ...p, started: 'replacement' })
    expect(f.network.verifyControl()).toBe(false);expect(f.network.lastFailure).toBe('PROCESS_CHANGED');expect(f.descriptors.size).toBe(0)
  })
  it('does not follow caller mutation of its original process records', () => {
    const f = fixture();Object.assign(f.control, { started: 'mutated' });f.peers.set(f.control.pid, { ...f.control })
    expect(f.network.verifyControl()).toBe(false);expect(f.network.lastFailure).toBe('PROCESS_CHANGED')
  })
  it.each(['host', 'different', 'device'])('rejects a switched or aliased control network: %s', mode => {
    const f = fixture();f.namespaces.set(f.control.pid + '/net', mode === 'host' ? { dev: 4n, ino: 30n }
      : mode === 'device' ? { dev: 5n, ino: 40n } : { dev: 4n, ino: 41n })
    expect(f.network.verifyControl()).toBe(false);expect(f.network.lastFailure).toBe('CONTROL_NAMESPACE');expect(f.descriptors.size).toBe(0)
  })
  it.each(['control', 'anchor', 'engine', 'server'])('rejects a private mount view for %s', which => {
    const f = fixture(), p = ({ control: f.control, anchor: f.anchor, engine: f.engine, server: f.server })[which]!
    f.namespaces.set(p.pid + '/mnt', { dev: 4n, ino: 21n })
    expect(which === 'control' || which === 'anchor' ? f.network.verifyControl() : f.network.verifyBackend(f.engine, f.server, 18011)).toBe(false)
    expect(f.network.lastFailure).toBe('MOUNT_VIEW');expect(f.descriptors.size).toBe(0)
  })
  it.each(['engine', 'server'])('keeps control valid while refusing a %s in the host network', which => {
    const f = fixture(), p = which === 'engine' ? f.engine : f.server
    f.namespaces.set(p.pid + '/net', { dev: 4n, ino: 30n })
    expect(f.network.verifyBackend(f.engine, f.server, 18011)).toBe(false);expect(f.network.lastFailure).toBe('BACKEND_NAMESPACE')
    expect(f.network.verifyControl()).toBe(true)
  })
  it.each(['CapEff','CapPrm','CapInh','CapBnd','CapAmb','NoNewPrivs','Uid','apparmor','malformed','missing'] as const)('does not qualify an engine with unsafe policy-management field %s',key=>{
    const f=fixture()
    if(key.startsWith('Cap'))f.engineStatus.set(key,'000001ffffffffff')
    else if(key==='apparmor')f.files.set('/proc/'+f.engine.pid+'/attr/current','another-daemon (enforce)')
    else if(key==='malformed')f.engineStatus.set('CapBnd','not-hex')
    else if(key==='missing')f.engineStatus.delete('CapBnd')
    else f.engineStatus.set(key,key==='Uid'?'0\t62001\t0\t0':'0')
    expect(f.network.verifyBackend(f.engine,f.server,18011)).toBe(false)
    expect(f.network.lastFailure).toBe('BACKEND_PRIVILEGES')
    expect(f.network.verifyControl()).toBe(true);expect(f.descriptors.size).toBe(0)
  })
  it('reads privileges from the captured original engine instead of a mutable caller object',()=>{
    const f=fixture(),pid=f.engine.pid
    f.engineStatus.set('CapBnd','000001ffffffffff')
    f.files.set('/proc/9999/status','Uid:\t0\t0\t0\t0\nNoNewPrivs:\t1\n'+['CapEff','CapPrm','CapInh','CapBnd','CapAmb'].map(k=>k+':\t0000000000000000').join('\n'))
    f.files.set('/proc/9999/attr/current','unconfined')
    f.native.inspectProcess.mockImplementation(value=>{if(value===pid)Object.assign(f.engine,{pid:9999});return f.peers.get(value)??null})
    expect(f.network.verifyBackend(f.engine,f.server,18011)).toBe(false)
    expect(f.network.lastFailure).toBe('BACKEND_PRIVILEGES')
  })
  it.each(['00000000', '0100020A', '00000000000000000000000000000000'])('rejects exposed listeners: %s', address => {
    const f = fixture();f.files.set('/proc/self/net/' + (address.length === 32 ? 'tcp6' : 'tcp'), header + row(address))
    expect(f.network.verifyBackend(f.engine, f.server, 18011)).toBe(false);expect(f.network.lastFailure).toBe('LISTENER_EXPOSED')
  })
  it.each(['0200007F', '00000000000000000000000001000000', '0000000000000000FFFF00000100007F'])('accepts only observed loopback sockets owned by the server: %s', address => {
    const f = fixture();f.files.set('/proc/self/net/tcp', header);f.files.set('/proc/self/net/' + (address.length === 32 ? 'tcp6' : 'tcp'), header + row(address))
    expect(f.network.verifyBackend(f.engine, f.server, 18011)).toBe(true);expect(f.descriptors.size).toBe(0)
  })
  it('decodes kernel TCP addresses using the actual host byte order', () => {
    const f = fixture();vi.mocked(endianness).mockReturnValue('BE');f.files.set('/proc/self/net/tcp', header + row('7F000001'))
    expect(f.network.verifyBackend(f.engine, f.server, 18011)).toBe(true)
    f.files.set('/proc/self/net/tcp', header + row('0A00007F'));expect(f.network.verifyBackend(f.engine, f.server, 18011)).toBe(false)
  })
  it('does not claim another process listener as the original server or infer readiness from no listeners', () => {
    const f = fixture();f.links.delete('7')
    expect(f.network.verifyBackend(f.engine, f.server, 18011)).toBe(false);expect(f.network.lastFailure).toBe('SERVER_LISTENER_MISSING')
    f.files.set('/proc/self/net/tcp', header);expect(f.network.verifyBackend(f.engine, f.server, 18011)).toBe(false)
  })
  it('tolerates short non-listener TIME_WAIT rows without losing the actual listening proof', () => {
    const f = fixture();f.files.set('/proc/self/net/tcp', header + row() + '1: 00000000:2345 00000000:0000 06\n')
    expect(f.network.verifyBackend(f.engine, f.server, 18011)).toBe(true)
  })
  it.each(['malformed', 'oversized', 'missing-ipv6'])('keeps incomplete TCP observations unknown: %s', mode => {
    const f = fixture()
    if (mode === 'malformed') f.files.set('/proc/self/net/tcp', header + 'bad-table')
    if (mode === 'oversized') f.files.set('/proc/self/net/tcp', 'x'.repeat(256 * 1024 + 1))
    if (mode === 'missing-ipv6') f.files.delete('/proc/self/net/tcp6')
    expect(f.network.verifyBackend(f.engine, f.server, 18011)).toBe(false);expect(f.network.lastFailure).toBe('OBSERVATION_UNAVAILABLE');expect(f.descriptors.size).toBe(0)
  })
  it('bounds descriptor enumeration and always closes the directory', () => {
    const f = fixture();for (let i = 10; i < 4110; i++) f.links.set(String(i), '/dev/null')
    expect(f.network.verifyBackend(f.engine, f.server, 18011)).toBe(false);expect(f.network.lastFailure).toBe('OBSERVATION_UNAVAILABLE')
    expect(f.closedDirectories()).toBe(1);expect(f.descriptors.size).toBe(0)
  })
  it('revalidates the original server after descriptor observation', () => {
    const f = fixture(), link = fs.readlinkSync
    vi.spyOn(fs, 'readlinkSync').mockImplementation((file => { f.peers.set(f.server.pid, { ...f.server, started: 'replacement' });return link(file) }) as typeof fs.readlinkSync)
    expect(f.network.verifyBackend(f.engine, f.server, 18011)).toBe(false);expect(f.network.lastFailure).toBe('PROCESS_CHANGED')
  })
  it('does not keep an earlier socket-ownership snapshot after the server closes that FD', () => {
    const f = fixture(), read = fs.readSync
    vi.spyOn(fs, 'readSync').mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
      f.links.delete('7');return read(...args)
    }) as typeof fs.readSync)
    expect(f.network.verifyBackend(f.engine, f.server, 18011)).toBe(false);expect(f.network.lastFailure).toBe('SERVER_LISTENER_MISSING')
    expect(f.descriptors.size).toBe(0)
  })
  it.each(['proc', 'ns'])('does not trust ordinary files or spoofed namespace text: %s', mode => {
    const f = fixture();if (mode === 'proc') f.badProc();else f.badNs()
    expect(f.network.verifyControl()).toBe(false);expect(f.network.lastFailure).toBe('OBSERVATION_UNAVAILABLE');expect(f.descriptors.size).toBe(0)
  })
  it.each(['Uid', 'Gid', 'Groups', 'NoNewPrivs', 'Seccomp', 'CapEff', 'CapPrm', 'CapInh', 'CapBnd', 'CapAmb'])('refuses unverified uplink privilege field %s', key => {
    const f = fixture();f.status.set(key, key.startsWith('Cap') ? '0000000000000001' : key === 'Groups' ? '62001' : '0')
    expect(f.network.verifyUplink(f.uplink, 62003, 62003)).toBe(false);expect(f.network.lastFailure).toBe('UPLINK_PRIVILEGES')
  })
  it.each([1, 2, 3, 4])('rejects changed fixed uplink argument %s', index => {
    const f = fixture();f.args[index] = index === 4 ? '2' : '--unqualified-option'
    expect(f.network.verifyUplink(f.uplink, 62003, 62003)).toBe(false);expect(f.network.lastFailure).toBe('UPLINK_ARGUMENTS')
  })
  it.each([[0, 62003], [62003, 0], [4294967295, 62003], [62003, 4294967295]])('rejects privileged or invalid uplink IDs %s/%s', (uid, gid) => {
    const f = fixture()
    expect(f.network.verifyUplink(f.uplink, uid, gid)).toBe(false);expect(f.network.lastFailure).toBe('UPLINK_PRIVILEGES')
  })
  it('requires the unprivileged parser to remain in the original host network', () => {
    const f = fixture();f.namespaces.set(f.uplink.pid + '/net', { dev: 4n, ino: 40n })
    expect(f.network.verifyUplink(f.uplink, 62003, 62003)).toBe(false);expect(f.network.lastFailure).toBe('BACKEND_NAMESPACE')
  })
  it('propagates lost shared OS ownership instead of turning it into a local observation failure', () => {
    const f = fixture(), read = fs.readSync
    vi.spyOn(fs, 'readSync').mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
      f.assertOwner.mockImplementation(() => { throw new Error('original owner revoked') });return read(...args)
    }) as typeof fs.readSync)
    expect(() => f.network.verifyBackend(f.engine, f.server, 18011)).toThrow('original owner revoked')
    expect(f.descriptors.size).toBe(0)
  })
})
