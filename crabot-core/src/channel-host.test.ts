import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ModuleBase, mountChannel, RpcError } from 'crabot-shared'
import { isSystemChannelIntakeParams, systemChannelOriginalSha256, type SystemChannelOriginal } from 'crabot-shared/dist/system-channel-intake.js'
import type { SystemChannelReceiver } from 'crabot-shared/dist/channel-plugin.js'
import { CordisChannelHost } from './channel-host.js'
vi.mock('crabot-shared/dist/runtime-rpc.js', async original => ({
  ...await original<typeof import('crabot-shared/dist/runtime-rpc.js')>(),
  getProcessRpcPeer: () => ({}),
}))
afterEach(() => vi.restoreAllMocks())

describe('Cordis platform business adapter', () => {
  it('retains sensitive handler metadata and disposes only the owning platform resources', async () => {
    const stopped = vi.fn(), started = vi.fn()
    class Platform extends ModuleBase {
      constructor() {
        super({ moduleId: 'voice-fixture', moduleType: 'channel', version: '0.1.1', protocolVersion: '0.9.0', port: 19099 })
        this.registerMethod('voice_output', (_params, metadata) => {
          if (metadata?.authorizationBearer !== 'synthetic-bearer') throw new RpcError('UNAUTHORIZED', 'credential required')
          return { accepted: true }
        })
      }
      protected async onStart() { started() }
      protected async onStop() { stopped() }
      protected async getHealthStatus() { return 'degraded' as const }
      protected async getHealthDetails() { return { platform_connected: true } }
    }
    const config = { module_id: 'voice-fixture', module_type: 'channel' as const, version: '0.1.1', protocol_version: '0.9.0' }
    const platform = new Platform()
    const host = new CordisChannelHost({ createConfig: () => config, apply: (ctx) => mountChannel(ctx, platform) }, config, 19099)
    const second = new CordisChannelHost({ createConfig: () => config, apply: (ctx) => mountChannel(ctx, new Platform()) }, config, 19100)
    await (host as any).onStart()
    await (second as any).onStart()
    expect(started).toHaveBeenCalledTimes(2)
    expect(() => (host as any).methodHandlers.get('voice_output')({})).toThrow('credential required')
    expect(await (host as any).methodHandlers.get('voice_output')({}, { authorizationBearer: 'synthetic-bearer' })).toEqual({ accepted: true })
    expect(await (host as any).getHealthDetails()).toEqual({ platform_connected: true })
    expect(await (host as any).getHealthStatus({})).toBe('degraded')
    await host.stop()
    expect(stopped).toHaveBeenCalledTimes(1)
    expect(await (second as any).getHealthDetails()).toEqual({ platform_connected: true })
    await second.stop()
    expect(stopped).toHaveBeenCalledTimes(2)
  })
})

describe('current platform binding after the fixed Admin loses a return or restarts', () => {
  it.each([false,true])('only a new platform call reopens the original account; stop during reopen=%s', async stop => {
    const config = {module_id:'ch',module_type:'channel' as const,version:'1',protocol_version:'1'}
    const account = {platform_account_id:'original-bot'}
    const m: SystemChannelOriginal = {kind:'original',platform_session_id:'room',message:{
      platform_message_id:'42',session:{channel_id:'ch',session_id:'s',type:'private'},
      sender:{platform_user_id:'u',platform_display_name:'name'},content:{type:'text',text:'fixture'},
      features:{is_mention_crab:false},platform_timestamp:new Date().toISOString()
    }}
    let receiver!:SystemChannelReceiver
    const calls:string[]=[]
    const reopening=Promise.withResolvers<void>()
    let first=true
    const host = new CordisChannelHost({createConfig:()=>config,apply:async()=>{throw Error('unprotected')},
      async applySystemChannel(ctx,c,r){
        receiver=r
        await r.open(account)
        ctx.crabotChannels.set(c.module_id,{methods:{},getHealthDetails:async()=>({})})
      }},config,19901,true)
    const client=(host as any).rpcClient
    vi.spyOn(client,'callModuleManager').mockResolvedValue({registered:true})
    vi.spyOn(client,'callModuleManagerSensitive').mockImplementation(async (...args: unknown[])=>{
      const params=args[1]
      if(!isSystemChannelIntakeParams(params))throw Error('invalid')
      calls.push(params.action)
      expect(params.account).toEqual(account)
      if(params.action==='open'){
        if(calls.length>1)await reopening.promise
        return {state:'ready'}
      }
      if(first){first=false;throw Error('original reply lost')}
      return {state:'accepted',receipt_id:'original',original_sha256:systemChannelOriginalSha256(params.account,params.original)}
    })
    try{
      await (host as any).onStart()
      await host.register()
      await expect(receiver.submit(m)).rejects.toThrow('lost')
      expect(await (host as any).getHealthDetails()).toMatchObject({ordinary_intake:'waiting_for_original_admin'})
      await new Promise<void>(r=>setImmediate(r))
      expect(calls).toEqual(['open','submit'])
      await expect(receiver.open({platform_account_id:'other-bot'})).rejects.toThrow()
      const current=Promise.allSettled([receiver.submit(m),receiver.submit(m)])
      await new Promise<void>(r=>setImmediate(r))
      expect(calls).toEqual(['open','submit','open'])
      if(stop)await (host as any).onStop()
      reopening.resolve()
      const results=await current
      if(!stop)expect(await (host as any).getHealthDetails()).toEqual({})
      expect(results.map(result=>result.status)).toEqual(stop?['rejected','rejected']:['fulfilled','fulfilled'])
      expect(calls).toEqual(stop?['open','submit','open']:['open','submit','open','submit','submit'])
    }finally{reopening.resolve();if(!stop)await (host as any).onStop()}
  })
})

async function runChannelHostChild(
  pluginCode: string,
  onRpcCall?: (
    msg: { id: string; call: { method: string } },
    reply: (error: { code: string; message: string }) => void,
    rpc: { replyResult: (value?: unknown) => void; callMethod: (id: string, method: string, params?: unknown) => void },
  ) => void,
  timeoutMs = 3000,
  onRpcReply?: (msg: { kind: string; id: string; value?: unknown; error?: unknown }) => void,
  systemPlugin?: 'v1' | 'legacy',
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-channel-host-'))
  const pluginPath = path.join(dir, systemPlugin ? 'dist/main.js' : 'plugin.cjs')
  if (systemPlugin) {
    await fs.mkdir(path.dirname(pluginPath))
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({
      main: 'dist/main.js', ...(systemPlugin === 'v1' ? { crabot: { system_channel_intake: 1 } } : {}),
    }))
  }
  await fs.writeFile(pluginPath, pluginCode, 'utf8')
  const child = spawn(process.execPath, [path.resolve('dist/channel-host.js')], {
    env: {
      ...process.env,
      CRABOT_RPC_TRANSPORT: 'ipc',
      Crabot_PORT: '21099',
      CRABOT_CHANNEL_PLUGIN_PATH: pluginPath,
      ...(systemPlugin ? { CRABOT_SYSTEM_CHANNEL_INTAKE: '1' } : {}),
    },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    serialization: 'advanced',
  })
  let stderr = ''
  child.stderr!.on('data', chunk => { stderr += String(chunk) })
  if (onRpcCall || onRpcReply) {
    child.on('message', (msg: unknown) => {
      const rpc = msg as { type?: string; kind?: string; id?: string; call?: { method: string }; value?: unknown; error?: unknown }
      if (rpc?.type !== 'crabot:rpc' || !rpc.id) return
      if (rpc.kind === 'call' && rpc.call && onRpcCall) {
        onRpcCall(
          { id: rpc.id, call: rpc.call },
          error => {
            if (child.connected) child.send({ type: 'crabot:rpc', kind: 'error', id: rpc.id, error })
          },
          {
            replyResult: (value = {}) => {
              if (child.connected) child.send({ type: 'crabot:rpc', kind: 'result', id: rpc.id, value })
            },
            callMethod: (id, method, params = {}) => {
              if (child.connected) {
                child.send({ type: 'crabot:rpc', kind: 'call', id, call: { target: 21099, source: 'module-manager', method, params } })
              }
            },
          },
        )
      } else if ((rpc.kind === 'result' || rpc.kind === 'error') && onRpcReply) {
        onRpcReply({ kind: rpc.kind, id: rpc.id, value: rpc.value, error: rpc.error })
      }
    })
  }
  const closed = once(child, 'close') as Promise<[number | null, NodeJS.Signals | null]>
  try {
    const [code, signal] = await Promise.race([
      closed,
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`channel-host timed out after ${timeoutMs}ms (stderr=${stderr})`)), timeoutMs)
        closed.finally(() => clearTimeout(timer))
      }),
    ])
    return { code, signal, stderr }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
    await fs.rm(dir, { recursive: true, force: true })
  }
}

describe('registered Linux system Channel intake', () => {
  const plugin = `
    exports.createConfig = () => ({module_id:'tg-fixture',module_type:'channel',version:'1',protocol_version:'1'});
    exports.apply = () => {throw Error('legacy consumption');};
    exports.applySystemChannel = async (ctx, conf, intake) => {
      console.error('platform started'); await intake.open({platform_account_id:'qa-account'});
      console.error('platform consuming'); ctx.crabotChannels.set(conf.module_id,{ methods:{},getHealthDetails:async()=>({}) });
    };
  `
  it('blocks an old package before loading any top-level platform code', async () => {
    const result = await runChannelHostChild('throw Error("legacy plugin executed")', undefined, 3000, undefined, 'legacy')
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('升级')
    expect(result.stderr).not.toContain('legacy plugin executed')
  })
  it('a rejected registration prevents the selected plugin from starting the platform', async () => {
    const result = await runChannelHostChild(plugin, ({call}, fail) => {
      expect(call.method).toBe('register')
      fail({code:'SERVICE_UNAVAILABLE',message:'register rejected'})
    }, 3000, undefined, 'v1')
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('register rejected')
    expect(result.stderr).not.toMatch(/platform started|legacy consumption/)
  })
  it.each([false, true])('only consumes upon original Admin readiness (%s)', async ready => {
    const order: string[] = []
    const result = await runChannelHostChild(plugin, ({call}, _fail, rpc) => {
      order.push(call.method)
      if (call.method === 'register') rpc.replyResult({registered:true})
      if (call.method === 'system_channel_intake') {
        rpc.replyResult(ready ? {state:'ready'} : {subscriber_count:1})
        if (ready) setTimeout(() => rpc.callMethod('close','shutdown'), 20)
      }
    }, 3000, undefined, 'v1')
    expect(order).toEqual(['register','system_channel_intake'])
    expect(result.code).toBe(ready ? 0 : 1)
    expect(result.stderr).toContain('platform started')
    expect(result.stderr.includes('platform consuming')).toBe(ready)
    expect(result.stderr).not.toContain('legacy consumption')
  })
})

describe('CordisChannelHost startup failure process exit', () => {
  it('exits with code 1 instead of hanging on IPC when plugin startup fails', async () => {
    const result = await runChannelHostChild(`
      exports.createConfig = () => ({ module_id: 'slack-fixture', module_type: 'channel', version: '0.1.0', protocol_version: '0.2.0' });
      exports.apply = async () => { throw new Error('simulated auth.test failure'); };
    `)
    expect(result.code).toBe(1)
    expect(result.signal).toBeNull()
    expect(result.stderr).toContain('Cordis Channel startup failed:')
    expect(result.stderr).toContain('simulated auth.test failure')
  })

  it('logs cleanup failure without masking startup error and still exits with code 1', async () => {
    const result = await runChannelHostChild(
      `
        exports.createConfig = () => ({ module_id: 'cleanup-fail-fixture', module_type: 'channel', version: '0.1.0', protocol_version: '0.2.0' });
        exports.apply = async (ctx, config) => {
          ctx.logger.error = err => { throw err; };
          await ctx.effect(() => {
            ctx.crabotChannels.set(config.module_id, {
              methods: {},
              getHealthDetails: async () => ({}),
            });
            return async () => { throw new Error('cleanup boom'); };
          });
        };
      `,
      ({ call }, reply) => {
        if (call.method === 'register') reply({ code: 'SERVICE_UNAVAILABLE', message: 'register rejected' })
      },
    )
    expect(result.code).toBe(1)
    expect(result.signal).toBeNull()
    expect(result.stderr).toContain('Cordis Channel cleanup failed:')
    expect(result.stderr).toContain('Cordis Channel startup failed:')
    expect(result.stderr).toContain('register rejected')
  })

  it('exits with code 0 after shutdown RPC even when third-party SDK handles remain refd', async () => {
    let shutdownReply: { kind: string; id: string; value?: unknown; error?: unknown } | undefined
    const result = await runChannelHostChild(
      `
        exports.createConfig = () => ({ module_id: 'leaky-sdk-fixture', module_type: 'channel', version: '0.1.0', protocol_version: '0.2.0' });
        exports.apply = async (ctx, config) => {
          await ctx.effect(() => {
            setInterval(() => {}, 60000);
            ctx.crabotChannels.set(config.module_id, {
              methods: {},
              getHealthDetails: async () => ({}),
            });
            return async () => {};
          });
        };
      `,
      ({ call }, _replyError, rpc) => {
        if (call.method === 'register') {
          rpc.replyResult({})
          setTimeout(() => rpc.callMethod('stop-1', 'shutdown'), 20)
        }
      },
      2000,
      reply => {
        if (reply.id === 'stop-1') shutdownReply = reply
      },
    )
    expect(shutdownReply).toMatchObject({ kind: 'result', id: 'stop-1', value: {} })
    expect(result.code).toBe(0)
    expect(result.signal).toBeNull()
  })
})
