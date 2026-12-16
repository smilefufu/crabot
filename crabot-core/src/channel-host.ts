import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { Context } from 'cordis'
import type { Event, ChannelService, HealthResult } from 'crabot-shared'
import { ModuleBase } from 'crabot-shared/dist/module-base.js'
import { getProcessRpcPeer } from 'crabot-shared/dist/runtime-rpc.js'
import type { SystemChannelReceiver } from 'crabot-shared/dist/channel-plugin.js'
import { isSystemChannelIntakeParams, isSystemChannelIntakeResult, type SystemChannelAccount,
  type SystemChannelIntakeParams } from 'crabot-shared/dist/system-channel-intake.js'

interface ChannelConfig {
  module_id: string
  module_type: 'channel'
  version: string
  protocol_version: string
  runtime_bearer?: string
}
interface ChannelPlugin {
  apply(ctx: Context, config: ChannelConfig): Promise<void>
  applySystemChannel?(ctx: Context, config: ChannelConfig, receiver: SystemChannelReceiver): Promise<void>
  createConfig(env: NodeJS.ProcessEnv): ChannelConfig
}
declare module 'cordis' {
  interface Context { crabotChannels: Map<string, ChannelService> }
  interface Events { 'crabot/channel-event'(event: Event): Promise<void> | void }
}

/** The managed process provides transport; the plugin owns platform business and resources. */
export class CordisChannelHost extends ModuleBase {
  private readonly context = new Context()
  private channel?: ChannelService
  private readonly lifetime = new AbortController()

  constructor(private readonly plugin: ChannelPlugin, private readonly pluginConfig: ChannelConfig, port: number,
    private readonly systemIntake = false) {
    super({ moduleId: pluginConfig.module_id, moduleType: pluginConfig.module_type,
      version: pluginConfig.version, protocolVersion: pluginConfig.protocol_version, port })
  }

  protected async onStart(): Promise<void> {
    if (!getProcessRpcPeer()) throw new Error('Cordis Channel requires managed IPC')
    this.context.provide('crabotChannels', new Map())
    this.context.on('crabot/channel-event', event => this.rpcClient.publishEvent(event, this.config.moduleId).then(() => {}))
    if (!this.systemIntake) await this.mount(this.plugin)
  }

  override async register(bearer?: string): Promise<void> {
    await super.register(bearer)
    if (!this.systemIntake) return
    const { signal } = this.lifetime
    signal.throwIfAborted()
    const apply = this.plugin.applySystemChannel
    if (!apply) throw new Error('当前渠道版本缺少可靠收件入口。请在管理后台升级该渠道并重新启动。')
    let bound: SystemChannelAccount | undefined
    let ready = false
    const call = async (params: SystemChannelIntakeParams) => {
      signal.throwIfAborted()
      if (!getProcessRpcPeer() || !isSystemChannelIntakeParams(params)) throw new Error('渠道原件或原连接无法核实。')
      const result = await this.rpcClient.callModuleManagerSensitive('system_channel_intake', params, this.config.moduleId, { timeoutMs: 5000 })
      signal.throwIfAborted()
      if (!isSystemChannelIntakeResult(result, params)) throw new Error('未收到本人后台对该原件的有效回执。')
      return result
    }
    const receiver: SystemChannelReceiver = { signal,
      open: async account => {
        if (bound) throw new Error('本次渠道运行已有平台绑定。')
        bound = Object.freeze({ ...account })
        await call({ action: 'open', account: bound })
        ready = true
      },
      submit: async original => {
        if (!ready || !bound || original.message.session.channel_id !== this.config.moduleId) throw new Error('渠道尚未按原账号开放收件。')
        const result = await call({ action: 'submit', account: bound, original })
        if (result.state === 'ready') throw new Error('缺少原件收件回执。')
        return result
      },
    }
    await this.mount({ ...this.plugin, apply: (ctx, config) => apply(ctx, config, receiver) })
    if (!ready) throw new Error('渠道未核实其当前平台账号。请检查配置并重新启动。')
  }

  private async mount(plugin: ChannelPlugin): Promise<void> {
    try {
      await this.context.plugin(plugin, this.pluginConfig)
      this.channel = this.context.crabotChannels.get(this.config.moduleId)
      if (!this.channel) throw new Error('Cordis plugin did not provide its channel instance')
      for (const [method, handler] of Object.entries(this.channel.methods)) {
        this.registerMethod(method, handler)
      }
    } catch (error) {
      await this.context.fiber.dispose()
      throw error
    }
  }

  protected async onStop(): Promise<void> { this.lifetime.abort(); await this.context.fiber.dispose() }
  protected async getHealthStatus(details: Record<string, unknown>): Promise<HealthResult['status']> {
    const status = await super.getHealthStatus(details)
    if (this.systemIntake && !this.channel) return 'degraded'
    if (status !== 'healthy' || !this.channel?.getHealthStatus) return status
    return this.channel.getHealthStatus(details)
  }
  protected exitAfterStop(): void {
    setTimeout(() => process.exit(0), 20)
  }
  protected async getHealthDetails(): Promise<Record<string, unknown>> {
    if (this.systemIntake && !this.channel) return { ordinary_intake: 'waiting_for_original_admin' }
    if (!this.channel) throw new Error('Cordis channel has not started')
    return this.channel.getHealthDetails()
  }
}

export async function startCordisChannel(): Promise<CordisChannelHost> {
  const pluginPath = process.env.CRABOT_CHANNEL_PLUGIN_PATH
  const port = Number(process.env.Crabot_PORT)
  if (!pluginPath || !path.isAbsolute(pluginPath)) throw new Error('Managed plugin path is required')
  if (!Number.isInteger(port) || port < 1) throw new Error('Managed runtime address is required')
  const systemIntake = process.env.CRABOT_SYSTEM_CHANNEL_INTAKE === '1'
  if (systemIntake) {
    if (!getProcessRpcPeer()) throw new Error('可靠收件需要本实例的原连接。')
    const root = path.dirname(path.dirname(pluginPath))
    if (pluginPath !== path.join(root, 'dist/main.js')) throw new Error('找不到当前已选渠道的正式入口。')
    const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
    if (manifest?.main !== 'dist/main.js' || manifest?.crabot?.system_channel_intake !== 1) {
      throw new Error('当前渠道版本未声明可靠收件能力。请在管理后台升级该渠道并重新启动。')
    }
  }
  const plugin = require(pluginPath) as ChannelPlugin
  const config = plugin.createConfig(process.env)
  const host = new CordisChannelHost(plugin, config, port, systemIntake)
  const shutdown = (): void => { host.stop().catch(error => { console.error(error); process.exitCode = 1 }) }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  try {
    await host.start()
    await host.register(config.runtime_bearer)
    host.exitProcessOnStop = true
    return host
  } catch (error) {
    process.removeListener('SIGINT', shutdown)
    process.removeListener('SIGTERM', shutdown)
    await host.stop().catch(stopError => { console.error('Cordis Channel cleanup failed:', stopError) })
    throw error
  }
}

if (require.main === module) {
  startCordisChannel().catch(error => {
    console.error('Cordis Channel startup failed:', error)
    process.exitCode = 1
    process.channel?.unref()
  })
}
