import fs from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { RuntimeRpcError } from 'crabot-shared'
import type { GetLocalUserSandboxStatusResult } from 'crabot-shared/dist/execution-protection-status.js'
import { isVerifiedUserSandboxSetting } from 'crabot-shared/dist/user-sandbox-setting.js'
import { executionControlOwner } from './execution-control-authority.js'
import { connectExecutionControl, type ExecutionControlClient } from './execution-control-client.js'
import { controlUuid } from './execution-control-protocol.js'
import { isExecutionControlStatus } from './execution-control-status.js'
import { createLinuxUserSandboxWriter } from './linux-user-sandbox-enable.js'
import type { ExecutionControlStatus } from './execution-control-types.js'
import type { CreateUserSandboxSettingAuthority } from './user-sandbox-setting-channel.js'

const unavailable = () => new RuntimeRpcError('NOT_READY', '无法核实本机个人沙盒设置，请检查原安装和启动服务后重试。')

/** Only the Core running from the original Root-selected payload can query these facts. */
export function linuxUserSandboxReadback(coreRoot: string, dataDir: string, version: string | null) {
  const native = require('../../scripts/lib/process-identity.cjs')
  const { assertSelectedCli } = require('../../scripts/lib/cli-location.cjs')
  const waitForReadinessSlot: () => Promise<void> = require('../../scripts/lib/execution-readiness.cjs')(unavailable)
  function current() {
    const installation = assertSelectedCli(coreRoot), uid = process.getuid?.()
    if (process.platform !== 'linux' || !uid || uid !== process.geteuid?.() || (process.env.CRABOT_PORT_OFFSET || '0') !== '0'
      || installation?.root !== '/opt/crabot-user-sandbox' || installation.scope !== 'user'
      || installation.coreRoot !== coreRoot || coreRoot !== installation.root + '/releases/' + installation.id) throw unavailable()
    const peer = native.inspectProcess(process.pid)
    const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
    if (!peer || peer.pid !== process.pid || peer.owner !== String(uid) || !controlUuid(boot)) throw unavailable()
    return executionControlOwner(peer, dataDir, boot)
  }

  async function query(includeStatus: boolean) {
    let client: ExecutionControlClient | undefined
    try {
      if (includeStatus) await waitForReadinessSlot()
      const runtime = current()
      client = await connectExecutionControl('/run/crabot-execution-control', native.inspectPeerCredentials,
        { inFlight: 1, frameBytes: 8192, pendingBytes: 16392, requestMs: 2000 })
      const result = await client.call({ method: 'read_user_sandbox_setting' })
      if (!result || !('setting' in result) || !isDeepStrictEqual(result.runtime, runtime)) throw unavailable()
      const available = result.owner_verification === 'available'
      if (Object.keys(result).sort().join(',') !== (available ? 'owner_verification,runtime,setting' : 'runtime,setting')) throw unavailable()
      const { setting } = result
      if (!isVerifiedUserSandboxSetting(setting) || !controlUuid(setting.installation_id)
        || setting.owner !== String(process.getuid?.())) throw unavailable()
      if (setting.settings_revision === 0 && (setting.running_policy !== 'enabled' || setting.desired_policy !== 'enabled')) throw unavailable()
      let status: ExecutionControlStatus | undefined
      if (includeStatus && setting.running_policy === 'enabled') {
        const facts = await client.call({ method: 'get_status' })
        if (!isExecutionControlStatus(facts) || !isDeepStrictEqual(facts.owner, runtime)) throw unavailable()
        status = facts
      }
      if (!isDeepStrictEqual(current(), runtime)) throw unavailable()
      return { runtime, setting, status, available }
    } catch { throw unavailable() }
    finally { client?.close() }
  }

  const createUserSandboxSettingAuthority: CreateUserSandboxSettingAuthority = verify => {
    const writer = createLinuxUserSandboxWriter(verify, current, native.inspectPeerCredentials)
    return {
      read: async () => (await query(false)).setting,
      async confirmDisable(change, signal) {
        if (change.owner !== String(process.getuid?.())) throw unavailable()
        return writer.confirmDisable(change, signal)
      },
      async save(change, confirmation, signal) {
        if (change.owner !== String(process.getuid?.())) throw unavailable()
        return writer.save(change, confirmation, signal)
      },
    }
  }
  function report({ setting, status, available }: Awaited<ReturnType<typeof query>>, protectedWork: boolean): NonNullable<GetLocalUserSandboxStatusResult> {
    const { desired_policy, running_policy, settings_revision } = setting
    if (running_policy === 'enabled' && !status) throw unavailable()
    // A qualified backend alone cannot turn a management-only Core into a work executor.
    const missingBrokers = !protectedWork && status?.state === 'ready'
    return {
      deployment_mode: 'user', core_version: version, observed_at: new Date().toISOString(),
      state: missingBrokers ? 'not_ready' : status?.state ?? 'not_ready',
      reason_codes: missingBrokers ? ['PROFILE_UNQUALIFIED'] : status?.reason_codes ?? [],
      user_sandbox: { platform: 'linux', desired_policy, running_policy, settings_revision, owner_verification: available ? 'available' : 'unavailable' },
    }
  }

  async function bindProtectedWork() {
    const { runtime, setting } = await query(false)
    if (setting.running_policy !== 'enabled') return
    const installation = setting.installation_id
    // Bind identity only. No successful observation is a permit for the next operation.
    const verify = async () => {
      const facts = await query(true)
      if (!isDeepStrictEqual(facts.runtime, runtime) || facts.setting.installation_id !== installation
        || facts.setting.running_policy !== 'enabled' || !facts.status) throw unavailable()
      return facts
    }
    return {
      owner: Object.freeze(runtime),
      observe: async (): Promise<NonNullable<GetLocalUserSandboxStatusResult>> => report(await verify(), true),
      async assertReady(): Promise<void> {
        const facts = await verify().catch(() => undefined)
        if (facts?.status?.state !== 'ready') {
          throw new RuntimeRpcError('SERVICE_UNAVAILABLE', '当前无法核实个人沙盒已就绪，请到管理后台查看执行保护状态。')
        }
      },
    }
  }
  return {
    observe: async (): Promise<NonNullable<GetLocalUserSandboxStatusResult>> => report(await query(true), false),
    bindProtectedWork, createUserSandboxSettingAuthority,
  }
}
