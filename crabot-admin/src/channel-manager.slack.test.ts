import { installTestChannel } from '../tests/helpers/installed-channel.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ModuleBase, RpcError } from 'crabot-shared'
import { ChannelManager } from './channel-manager.js'
import { SlackOnboardingSessions } from './slack-onboarding-sessions.js'

class SlackConfigStub extends ModuleBase {
  private readonly configPath: string
  private credentials = { bot_token: '', app_token: '' }
  private onlyRespondToMentions = true
  private cache = { max_days: 30, max_messages_per_session: 1000 }

  constructor(moduleId: string, dataDir: string, env: Record<string, string>) {
    super({ moduleId, moduleType: 'channel', version: '0.1.6', protocolVersion: '0.2.0', port: 0 })
    this.configPath = path.join(dataDir, 'config.json')
    if (env.SLACK_BOT_TOKEN) this.credentials.bot_token = env.SLACK_BOT_TOKEN
    if (env.SLACK_APP_TOKEN) this.credentials.app_token = env.SLACK_APP_TOKEN
    if (env.SLACK_ONLY_RESPOND_TO_MENTIONS !== undefined) {
      this.onlyRespondToMentions = env.SLACK_ONLY_RESPOND_TO_MENTIONS === 'true'
    }
    if (env.SLACK_CACHE_MAX_DAYS !== undefined) {
      const n = Number(env.SLACK_CACHE_MAX_DAYS)
      if (Number.isFinite(n) && n > 0) this.cache.max_days = n
    }
    if (env.SLACK_CACHE_MAX_MESSAGES !== undefined) {
      const n = Number(env.SLACK_CACHE_MAX_MESSAGES)
      if (Number.isFinite(n) && n > 0) this.cache.max_messages_per_session = n
    }
    this.registerMethod('get_config', () => ({ config: this.maskedConfig() }))
    this.registerMethod('update_config', async (params: { config?: Record<string, any> }) => {
      const next = params?.config
      if (!next || typeof next !== 'object') throw new RpcError('INVALID_PARAMS', 'Invalid config')
      if (next.group && next.group.only_respond_to_mentions !== undefined) {
        if (typeof next.group.only_respond_to_mentions !== 'boolean') {
          throw new RpcError('INVALID_PARAMS', 'only_respond_to_mentions must be boolean')
        }
        this.onlyRespondToMentions = next.group.only_respond_to_mentions
      }
      if (next.cache && typeof next.cache === 'object') {
        if (next.cache.max_days !== undefined) {
          if (typeof next.cache.max_days !== 'number' || !Number.isFinite(next.cache.max_days) || next.cache.max_days <= 0) {
            throw new RpcError('INVALID_PARAMS', 'cache.max_days must be a positive number')
          }
          this.cache.max_days = next.cache.max_days
        }
        if (next.cache.max_messages_per_session !== undefined) {
          if (
            typeof next.cache.max_messages_per_session !== 'number' ||
            !Number.isFinite(next.cache.max_messages_per_session) ||
            next.cache.max_messages_per_session <= 0
          ) {
            throw new RpcError('INVALID_PARAMS', 'cache.max_messages_per_session must be a positive number')
          }
          this.cache.max_messages_per_session = next.cache.max_messages_per_session
        }
      }
      if (next.credentials && typeof next.credentials === 'object') {
        if (typeof next.credentials.bot_token === 'string' && next.credentials.bot_token !== '***') {
          this.credentials.bot_token = next.credentials.bot_token
        }
        if (typeof next.credentials.app_token === 'string' && next.credentials.app_token !== '***') {
          this.credentials.app_token = next.credentials.app_token
        }
      }
      await fs.mkdir(dataDir, { recursive: true })
      await fs.writeFile(
        this.configPath,
        JSON.stringify({
          config: {
            credentials: this.credentials,
            group: { only_respond_to_mentions: this.onlyRespondToMentions },
            cache: { ...this.cache },
          },
        }),
      )
      return {
        config: this.maskedConfig(),
        env_updates: {
          SLACK_ONLY_RESPOND_TO_MENTIONS: String(this.onlyRespondToMentions),
          SLACK_CACHE_MAX_DAYS: String(this.cache.max_days),
          SLACK_CACHE_MAX_MESSAGES: String(this.cache.max_messages_per_session),
        },
        requires_restart: false,
      }
    })
  }

  get listenPort(): number {
    return ((this as any).server.address() as { port: number }).port
  }

  private maskedConfig() {
    return {
      credentials: {
        bot_token: this.credentials.bot_token ? '***' : '',
        app_token: this.credentials.app_token ? '***' : '',
      },
      group: { only_respond_to_mentions: this.onlyRespondToMentions },
      cache: { ...this.cache },
    }
  }
}

const dirs: string[] = [], channels: SlackConfigStub[] = []
afterEach(async () => {
  for (const channel of channels.splice(0)) await channel.stop()
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true })
})
describe('Slack Admin -> real module RPC -> persistent restart',()=>{
  it('preserves uppercase through onboarding completion and rejects a differently cased duplicate before authorization', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'slack-case-integration-')); dirs.push(dir)
    const manager = new ChannelManager(dir, { registerModuleDefinition: vi.fn(), startModule: vi.fn() } as any)
    await installTestChannel(dir, 'slack'); await manager.initialize()
    const onboarder = {
      begin: vi.fn(async () => ({ session_id: '44444444-4444-4444-8444-444444444444', ui_mode: 'challenge_code' as const })),
      finish: vi.fn(async () => ({ env: { SLACK_BOT_TOKEN: 'xoxb-fixture', SLACK_APP_TOKEN: 'xapp-fixture' } })),
      poll: vi.fn(), cancel: vi.fn(),
    }
    const ensureMaster = vi.fn(async () => undefined)
    const sessions = new SlackOnboardingSessions(dir, ensureMaster)
    const begin = await sessions.begin('human:0', onboarder, { instance_name: 'Slack-Mixed' }, manager)
    await sessions.finish('human:0', begin.session_id, 'Slack-Mixed', onboarder, manager)
    expect(manager.getInstance('Slack-Mixed')?.id).toBe('Slack-Mixed')
    expect(manager.getInstance('slack-mixed')).toBeUndefined()
    expect((await manager.loadLocalConfig('Slack-Mixed'))?.SLACK_BOT_TOKEN).toBe('xoxb-fixture')
    await expect(sessions.begin('human:0', onboarder, { instance_name: 'slack-mixed' }, manager)).rejects.toMatchObject({ status: 409 })
    expect(onboarder.begin).toHaveBeenCalledTimes(1)
    expect(ensureMaster).not.toHaveBeenCalled()
    await expect(manager.createInstance({ implementation_id: 'channel-slack', name: 'slack-mixed' })).rejects.toThrow('already exists')
    expect(manager.listInstances().items.map(item => item.id)).toEqual(['Slack-Mixed'])
  })

  it.skipIf(process.platform === 'win32')('uses native Windows ACL tools when PATH contains a conflicting whoami', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'slack-native-acl-')); dirs.push(dir)
    const system = path.join(dir, 'windows'), tools = path.join(system, 'System32'), shadow = path.join(dir, 'shadow')
    await fs.mkdir(tools, { recursive: true }); await fs.mkdir(shadow)
    const marker = path.join(dir, 'shadow-invoked')
    await fs.writeFile(path.join(shadow, 'whoami'), `#!/bin/sh\nprintf wrong > '${marker}'\nexit 1\n`, { mode: 0o700 })
    await fs.writeFile(path.join(tools, 'whoami.exe'), `#!/bin/sh\nprintf '"fixture","S-1-5-21-123"\\n'\n`, { mode: 0o700 })
    await fs.writeFile(path.join(tools, 'icacls.exe'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    vi.stubEnv('SystemRoot', system); vi.stubEnv('PATH', `${shadow}${path.delimiter}${process.env.PATH}`)
    try {
      const manager = new ChannelManager(dir, {} as any)
      await (manager as any).atomicWriteFile(path.join(dir, 'admin-config.json'), '{}', 0o600)
      expect(await fs.readFile(path.join(dir, 'admin-config.json'), 'utf8')).toBe('{}')
      await expect(fs.access(marker)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { platform.mockRestore(); vi.unstubAllEnvs() }
  })

  it.skipIf(process.platform === 'win32')('keeps the previous credentials and removes the empty temporary file if ACL reset fails', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'slack-acl-reset-failure-')); dirs.push(dir)
    const system = path.join(dir, 'windows'), tools = path.join(system, 'System32')
    await fs.mkdir(tools, { recursive: true })
    await fs.writeFile(path.join(tools, 'whoami.exe'), `#!/bin/sh\nprintf '"fixture","S-1-5-21-123"\\n'\n`, { mode: 0o700 })
    await fs.writeFile(path.join(tools, 'icacls.exe'), '#!/bin/sh\nif [ "$2" = /reset ]; then [ ! -s "$1" ] && exit 1; exit 2; fi\nexit 0\n', { mode: 0o700 })
    const file = path.join(dir, 'credentials.json')
    await fs.writeFile(file, '{"bot_token":"xoxb-old-fixture"}')
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    vi.stubEnv('SystemRoot', system)
    try {
      const manager = new ChannelManager(dir, {} as any)
      await expect((manager as any).atomicWriteFile(file, '{"bot_token":"xoxb-new-fixture"}', 0o600)).rejects.toMatchObject({ code: 1 })
      expect(await fs.readFile(file, 'utf8')).toBe('{"bot_token":"xoxb-old-fixture"}')
      await expect(fs.access(`${file}.tmp`)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { platform.mockRestore(); vi.unstubAllEnvs() }
  })

  it('rolls back a new Slack instance if its initial private credential write fails, allowing a same-session retry', async () => {
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'slack-config-failure-')); dirs.push(dir)
    const manager=new ChannelManager(dir,{registerModuleDefinition:vi.fn()} as any)
    await installTestChannel(dir, 'slack'); await manager.initialize()
    const write=vi.spyOn(manager,'saveLocalConfig').mockRejectedValueOnce(new Error('fixture disk failure'))
    const params={implementation_id:'channel-slack',name:'slack-retry',auto_start:false,env:{SLACK_BOT_TOKEN:'xoxb-fixture',SLACK_APP_TOKEN:'xapp-fixture'}}
    await expect(manager.createInstance(params)).rejects.toThrow('fixture disk failure')
    expect(manager.getInstance('slack-retry')).toBeUndefined()
    expect(JSON.parse(await fs.readFile(path.join(dir,'channel-instances.json'),'utf8'))).not.toEqual(expect.arrayContaining([expect.objectContaining({id:'slack-retry'})]))
    write.mockRestore()
    expect((await manager.createInstance(params)).id).toBe('slack-retry')
  })

  it('discovers the builtin schema and retains false through runtime save and restart env',async()=>{
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'slack-admin-')); dirs.push(dir)
    let port=0
    const rpc={ registerModuleDefinition:vi.fn(), resolve:vi.fn(async()=>[{port}]), call:vi.fn(async(_port:number,method:string,params:any)=>{
      const result=await fetch(`http://127.0.0.1:${port}/${method}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:'test',source:'admin',method,params,timestamp:new Date().toISOString()})}).then(r=>r.json()) as any
      if(!result.success) throw Object.assign(new Error(result.error.message),{code:result.error.code})
      return result.data
    }) }
    const manager=new ChannelManager(dir,rpc as any); await installTestChannel(dir, 'slack'); await manager.initialize()
    const implementation=manager.getImplementation('channel-slack')!
    expect(implementation.config_schema).toMatchObject({properties:{SLACK_ONLY_RESPOND_TO_MENTIONS:{default:'true','x-runtime-path':'group.only_respond_to_mentions'}}})
    const instance=await manager.createInstance({implementation_id:'channel-slack',name:'slack-test',env:{SLACK_BOT_TOKEN:'xoxb-test',SLACK_APP_TOKEN:'xapp-test',SLACK_ONLY_RESPOND_TO_MENTIONS:'true'}})
    async function boot(){
      const env=await (manager as any).buildModuleEnv(instance)
      const channel=new SlackConfigStub(instance.id,env.DATA_DIR,env)
      channels.push(channel); await channel.start()
      port=channel.listenPort
      return channel
    }
    const first=await boot()
    if(process.platform==='win32'){
      const {promisify}=await import('node:util'),{execFile}=await import('node:child_process')
      const tmp=path.join(dir,'channel-configs','slack-test.json.tmp')
      await fs.writeFile(tmp,'')
      await promisify(execFile)(path.join(process.env.SystemRoot||process.env.SYSTEMROOT!,'System32','icacls.exe'),[tmp,'/grant:r','*S-1-5-32-545:R'],{windowsHide:true,timeout:15000})
    }
    const changed=await manager.updateConfig({instance_id:instance.id,config:{group:{only_respond_to_mentions:false}}})
    const credentialFile=path.join(dir,'channel-configs','slack-test.json')
    if(process.platform==='win32'){
      const {promisify}=await import('node:util'),{execFile}=await import('node:child_process')
      const {stdout}=await promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-Command',`$a=Get-Acl -LiteralPath $env:CRABOT_TEST_CREDENTIAL_FILE; @{protected=$a.AreAccessRulesProtected;own=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;allowed=@($a.Access | Where-Object AccessControlType -eq Allow | ForEach-Object {$_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value})} | ConvertTo-Json -Compress`],{windowsHide:true,timeout:45000,env:{...process.env,CRABOT_TEST_CREDENTIAL_FILE:credentialFile}})
      const acl=JSON.parse(stdout);expect(acl.protected).toBe(true);expect(acl.allowed).toEqual([acl.own])
    }else expect((await fs.stat(credentialFile)).mode & 0o777).toBe(0o600)
    expect(changed.requires_restart).toBe(false)
    expect(changed.config.group.only_respond_to_mentions).toBe(false)
    expect((await manager.loadLocalConfig(instance.id))?.SLACK_ONLY_RESPOND_TO_MENTIONS).toBe('false')
    await first.stop(); await boot()
    expect((await manager.getConfig(instance.id)).config.group.only_respond_to_mentions).toBe(false)
    const full=(await manager.getConfig(instance.id)).config
    expect(full.credentials.bot_token).toBe('***')
    // Real Admin form submits the full masked config, including derived Bot identity.
    await manager.updateConfig({instance_id:instance.id,config:{...full,group:{only_respond_to_mentions:true}}})
    const saved=await manager.loadLocalConfig(instance.id)
    expect(saved).toMatchObject({SLACK_BOT_TOKEN:'xoxb-test',SLACK_APP_TOKEN:'xapp-test',SLACK_ONLY_RESPOND_TO_MENTIONS:'true'})
    await expect(manager.updateConfig({instance_id:instance.id,config:{group:{only_respond_to_mentions:'invalid' as any}}})).rejects.toMatchObject({code:'INVALID_PARAMS'})
    expect(await manager.loadLocalConfig(instance.id)).toEqual(saved)
  }, 60000)
})
