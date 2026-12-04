import { execFile } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isManagedProviderHostname, managedProviderHostname } from 'crabot-shared/dist/agent-worker-terminal.js'
import { createLinuxExecutionProviderResolver, isManagedProviderAddress } from './execution-linux-provider-egress.js'

const dns = vi.hoisted(() => ({ setServers: vi.fn(), resolve4: vi.fn(), cancel: vi.fn() }))
vi.mock('node:dns/promises', () => ({ Resolver: class {
  setServers = dns.setServers
  resolve4 = dns.resolve4
  cancel = dns.cancel
} }))
vi.mock('node:child_process', () => ({ execFile: vi.fn() }))

beforeEach(() => vi.resetAllMocks())
afterEach(() => vi.useRealTimers())

function route(result: unknown) {
  vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _options: unknown,
    reply: (error: Error | null, value: string) => void) => {
    reply(null, JSON.stringify([result]))
    return {} as ReturnType<typeof execFile>
  }) as typeof execFile)
}

describe('qualified Provider route input', () => {
  it('takes the original HTTPS hostname from a native API endpoint', () => {
    expect(managedProviderHostname('https://Api.Example.com:443/v1')).toBe('api.example.com')
    for (const url of ['http://api.example.com/v1', 'https://api.example.com:5900/', 'https://x@api.example.com/v1',
      'https://127.0.0.1/', 'https://model.local/', 'https://api.example.com/#hash']) {
      expect(managedProviderHostname(url)).toBeUndefined()
    }
    expect(isManagedProviderHostname('api.example.com/v1')).toBe(false)
    expect(isManagedProviderHostname('a'.repeat(64) + '.example.com')).toBe(false)
  })

  it('declines special-purpose, loopback, private and non-IPv4 answers', () => {
    for (const address of ['0.1.2.3', '10.0.0.1', '100.100.100.200', '127.0.0.9', '169.254.0.1', '172.31.4.2',
      '192.0.0.9', '192.0.2.14', '192.168.0.5', '198.18.0.22', '198.51.100.8', '203.0.113.5', '224.1.2.3',
      '240.0.0.1', '255.255.255.255', '::ffff:127.0.0.1', '127.1']) {
      expect(isManagedProviderAddress(address)).toBe(false)
    }
    expect(isManagedProviderAddress('1.1.1.1')).toBe(true)
  })

  it('pins a unique validated address and queries the original uplink identity in the fixed host network', async () => {
    dns.resolve4.mockResolvedValue(['1.1.1.1', '1.1.1.1'])
    route({ dst: '1.1.1.1', dev: 'eth0', gateway: '192.168.17.1', uid: 62010 })
    const verify = vi.fn(), current = vi.fn()
    const resolve = createLinuxExecutionProviderResolver(62010, verify)
    await expect(resolve('api.example.com', current)).resolves.toEqual(['1.1.1.1'])
    expect(dns.setServers).toHaveBeenCalledWith(['10.0.2.3'])
    expect(dns.resolve4).toHaveBeenCalledWith('api.example.com.')
    expect(execFile).toHaveBeenCalledOnce()
    expect(execFile).toHaveBeenCalledWith('/usr/bin/nsenter',
      ['--net=/var/lib/crabot-execution/host-netns', '--', '/usr/sbin/ip', '-j', '-4', 'route', 'get', '1.1.1.1', 'uid', '62010'],
      expect.objectContaining({ timeout: 1500, maxBuffer: 8192 }), expect.any(Function))
    expect(verify).toHaveBeenCalledTimes(3)
    expect(current).toHaveBeenCalledTimes(3)
  })

  it.each([
    { dst: '1.1.1.1', dev: 'lo', type: 'local', uid: 62010 },
    { dst: '1.1.1.1', dev: 'eth0', uid: 62010 },
    { dst: '1.1.1.1', dev: 'eth0', gateway: '192.168.17.1', uid: 62011 },
  ])('declines a local, directly attached or mismatched route', async result => {
    dns.resolve4.mockResolvedValue(['1.1.1.1'])
    route(result)
    const resolve = createLinuxExecutionProviderResolver(62010, () => {})
    await expect(resolve('api.example.com', () => {})).rejects.toHaveProperty('code', 'NOT_READY')
  })

  it('refuses a mixed private/public answer before looking up any route', async () => {
    dns.resolve4.mockResolvedValue(['1.1.1.1', '192.168.1.6'])
    const resolve = createLinuxExecutionProviderResolver(62010, () => {})
    await expect(resolve('api.example.com', () => {})).rejects.toHaveProperty('code', 'NOT_READY')
    expect(execFile).not.toHaveBeenCalled()
  })

  it('bounds DNS and does not create a route after cancellation', async () => {
    vi.useFakeTimers()
    dns.resolve4.mockImplementationOnce(() => new Promise((_, reject) => {
      dns.cancel.mockImplementationOnce(() => reject(new Error('resolver cancelled')))
    }))
    const resolve = createLinuxExecutionProviderResolver(62010, () => {})
    const pending = expect(resolve('api.example.com', () => {})).rejects.toHaveProperty('code', 'NOT_READY')
    await vi.advanceTimersByTimeAsync(2500)
    await pending
    expect(dns.cancel).toHaveBeenCalledOnce()
    expect(execFile).not.toHaveBeenCalled()
  })
})
