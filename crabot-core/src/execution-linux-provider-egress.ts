import { execFile } from 'node:child_process'
import { Resolver } from 'node:dns/promises'
import { BlockList, isIPv4 } from 'node:net'
import path from 'node:path'
import { isManagedProviderHostname } from 'crabot-shared/dist/agent-worker-terminal.js'
import { ExecutionControlError } from './execution-control-protocol.js'

const { executionHostNamespaceDirectory } = require('../../scripts/lib/execution-host-namespace.mjs')
const hostNamespace = path.join(executionHostNamespaceDirectory, 'host-netns')
const unavailable = () => new ExecutionControlError('NOT_READY')
export const MAX_MANAGED_PROVIDER_ADDRESSES = 8

// This release accepts ordinary public unicast, excluding IANA special-purpose
// ranges and multicast even when an individual special range is routed.
const specialIPv4 = new BlockList()
const specialRanges: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.31.196.0', 24], ['192.52.193.0', 24], ['192.88.99.0', 24],
  ['192.168.0.0', 16], ['192.175.48.0', 24], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]
for (const [address, prefix] of specialRanges) specialIPv4.addSubnet(address, prefix, 'ipv4')

export function isManagedProviderAddress(value: unknown): value is string {
  return typeof value === 'string' && isIPv4(value) && !specialIPv4.check(value, 'ipv4')
}

export function managedProviderHosts(hostname: string, addresses: readonly string[]): string {
  return '127.0.0.1 localhost\n::1 localhost ip6-localhost ip6-loopback\n'
    + addresses.map(address => address + ' ' + hostname + '\n').join('')
}

export type LinuxExecutionProviderResolver = (hostname: string, current: () => void) => Promise<readonly string[]>

export function createLinuxExecutionProviderResolver(uplinkUid: number, verifyHostNetwork: () => void): LinuxExecutionProviderResolver {
  if (!Number.isSafeInteger(uplinkUid) || uplinkUid <= 0 || uplinkUid > 0xfffffffe) throw unavailable()
  return async (hostname, current) => {
    if (!isManagedProviderHostname(hostname)) throw unavailable()
    current()
    verifyHostNetwork()
    const resolver = new Resolver({ timeout: 1250, tries: 1 })
    resolver.setServers(['10.0.2.3'])
    const deadline = setTimeout(() => resolver.cancel(), 2500)
    let addresses: string[]
    try { addresses = [...new Set(await resolver.resolve4(hostname + '.'))].sort() }
    catch { throw unavailable() }
    finally { clearTimeout(deadline) }
    if (addresses.length === 0 || addresses.length > MAX_MANAGED_PROVIDER_ADDRESSES
      || !addresses.every(isManagedProviderAddress)) throw unavailable()

    // Query each route as the actual dedicated uplink identity. Re-use the
    // protected same-boot namespace reference before and after observation.
    for (const address of addresses) {
      current()
      verifyHostNetwork()
      let row
      try {
        const args = ['--net=' + hostNamespace, '--', '/usr/sbin/ip', '-j', '-4', 'route', 'get', address, 'uid', String(uplinkUid)]
        const stdout = await new Promise<string>((resolve, reject) => {
          execFile('/usr/bin/nsenter', args, { timeout: 1500, maxBuffer: 8192,
            env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C' } },
          (error, output) => error ? reject(error) : resolve(output))
        })
        const result = JSON.parse(stdout)
        if (Array.isArray(result) && result.length === 1) row = result[0]
      } catch { throw unavailable() }
      current()
      verifyHostNetwork()
      if (!row || row.dst !== address || row.uid !== uplinkUid
        || (row.type !== undefined && row.type !== 'unicast') || row.table === 'local'
        || typeof row.dev !== 'string' || !row.dev || row.dev === 'lo'
        || typeof row.gateway !== 'string' || !isIPv4(row.gateway) || /^(?:0|127)\./.test(row.gateway)) throw unavailable()
    }
    return addresses
  }
}
