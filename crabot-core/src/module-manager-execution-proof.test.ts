import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ModuleManager, { resolvePersonalExecutionReadyCheck } from './index.js'

const fixtures: Array<{ mm: any; directory: string }> = []
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    f.mm.processes.clear();f.mm.runtimeBearers.clear()
    await f.mm.stop();fs.rmSync(f.directory,{recursive:true,force:true})
  }
  vi.restoreAllMocks()
})
function fixture(protectedCore = true) {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'crabot-execution-proof-'))
  const verify=vi.fn(async()=>{})
  const mm=new ModuleManager({modules:[],shutdown_timeout:.1},directory,protectedCore?{assertExecutionReady:verify}:{}) as any
  const child={exitCode:null as number|null,signalCode:null as string|null}
  const record={token:'exact-current-Agent-runtime',child,revoked:false}
  mm.runtimeBearers.set('crabot-agent',record);mm.processes.set('crabot-agent',child)
  const handler=mm.methodHandlers.get('verify_execution_ready')
  fixtures.push({mm,directory})
  return {mm,directory,child,record,verify,call:(params:unknown={},token:string|undefined=record.token)=>handler(params,{authorizationBearer:token})}
}
describe('Core Agent current execution-protection proof',()=>{
  it('registers the fixed readonly method and freshly verifies each current-child request',async()=>{
    const f=fixture()
    await expect(f.call()).resolves.toEqual({ready:true});await expect(f.call()).resolves.toEqual({ready:true})
    expect(f.verify).toHaveBeenCalledTimes(2)
    expect(fs.readdirSync(f.directory)).not.toContain('resource-commitments.json')
  })
  it.each([null,[],{uid:62002},{owner:'other'},{ready:true},{path:'/anywhere'},{generation:'old'}])('refuses a nonempty or malformed request: %j',async params=>{
    const f=fixture();await expect(f.call(params)).rejects.toMatchObject({code:'INVALID_PARAMS'});expect(f.verify).not.toHaveBeenCalled()
  })
  it('requires transport authentication rather than source or a request-body token',async()=>{
    const f=fixture()
    await expect(f.call({},'')).rejects.toMatchObject({code:'UNAUTHORIZED'})
    await expect(f.call({},'Admin-or-Agent-CLI-token')).rejects.toMatchObject({code:'FORBIDDEN'})
    await expect(f.call({authorizationBearer:f.record.token},'')).rejects.toMatchObject({code:'INVALID_PARAMS'})
    expect(f.verify).not.toHaveBeenCalled()
  })
  it.each(['revoked','exited','signalled','untracked'])('rejects the old %s child before querying protection',async kind=>{
    const f=fixture()
    if(kind==='revoked')f.record.revoked=true
    if(kind==='exited')f.child.exitCode=1
    if(kind==='signalled')f.child.signalCode='SIGTERM'
    if(kind==='untracked')f.mm.processes.delete('crabot-agent')
    await expect(f.call()).rejects.toMatchObject({code:'FORBIDDEN'});expect(f.verify).not.toHaveBeenCalled()
  })
  it('does not interpret a missing policy verifier as user-mode opt-out or permission',async()=>{
    const f=fixture(false);await expect(f.call()).rejects.toMatchObject({code:'SERVICE_UNAVAILABLE'});expect(f.verify).not.toHaveBeenCalled()
  })
  it('hides backend error bodies and does not retry an unavailable policy',async()=>{
    const f=fixture();f.verify.mockRejectedValue(new Error('private backend response and platform key'))
    await expect(f.call()).rejects.toMatchObject({code:'SERVICE_UNAVAILABLE',message:'Execution protection is unavailable'})
    expect(f.verify).toHaveBeenCalledOnce()
  })
  it.each(['revoked','replacement','exited','signalled','shutdown'])('rejects %s during the asynchronous original-Core policy read',async kind=>{
    const f=fixture();let release!:()=>void
    f.verify.mockImplementationOnce(()=>new Promise<void>(resolve=>{release=resolve}))
    const pending=f.call();expect(f.verify).toHaveBeenCalledOnce()
    if(kind==='revoked')f.record.revoked=true
    if(kind==='replacement'){
      const child={exitCode:null,signalCode:null};f.mm.processes.set('crabot-agent',child)
      // Even an equal token in a new internal record cannot finish the old call.
      f.mm.runtimeBearers.set('crabot-agent',{...f.record,child})
    }
    if(kind==='exited')f.child.exitCode=0
    if(kind==='signalled')f.child.signalCode='SIGTERM'
    if(kind==='shutdown')f.mm.isShuttingDown=true
    release();await expect(pending).rejects.toMatchObject({code:kind==='shutdown'?'SERVICE_UNAVAILABLE':'FORBIDDEN'})
  })
  it('rejects shutdown before any protection read',async()=>{
    const f=fixture();f.mm.isShuttingDown=true
    await expect(f.call()).rejects.toMatchObject({code:'SERVICE_UNAVAILABLE'});expect(f.verify).not.toHaveBeenCalled()
  })
  it('does not clear an existing management-only cutover gate',async()=>{
    const f=fixture();f.mm.managementOnly=true
    await expect(f.call()).rejects.toMatchObject({code:'SERVICE_UNAVAILABLE'});expect(f.verify).not.toHaveBeenCalled()
  })
  it.each([
    ['verified personal release', { scope: 'user', selected: true }],
    ['historical source personal deployment', null],
  ])('keeps verify_execution_ready and Admin Chat ready for %s until host selection fails', async (_label, selection) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-personal-execution-proof-'))
    let hostAllowed = true
    const assertExecutionReady = resolvePersonalExecutionReadyCheck('/repo', directory, {
      selectedHostInstallation: () => {
        if (!hostAllowed) throw Object.assign(new Error('当前个人安装无法核验。'), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })
        return selection
      },
      isDevelopmentTree: () => false,
    })
    const mm = new ModuleManager({ port: 19999, modules: [], shutdown_timeout: 0.1 }, directory, { transport: 'ipc', assertExecutionReady }) as any
    const agentChild = { exitCode: null as number | null, signalCode: null as string | null }
    const agentRecord = { token: 'personal-agent-token', child: agentChild, revoked: false }
    mm.runtimeBearers.set('crabot-agent', agentRecord)
    mm.processes.set('crabot-agent', agentChild)
    const adminChild = { pid: process.pid, exitCode: null as number | null, signalCode: null as string | null }
    mm.modules.set('admin-web', { module_type: 'admin', status: 'running', pid: adminChild.pid })
    mm.processes.set('admin-web', adminChild)
    mm.childStates.set(adminChild, { child: adminChild, rootPid: adminChild.pid, moduleId: 'admin-web', runtimeId: 'original', reachedRunning: true })
    const verifyAgent = mm.methodHandlers.get('verify_execution_ready')
    const verifyAdminChat = () => mm.dispatchRuntimeCall({ target: 19999, source: 'admin-web', method: 'verify_admin_chat_execution_ready', params: {} }, undefined, adminChild)
    try {
      await expect(verifyAgent({}, { authorizationBearer: agentRecord.token })).resolves.toEqual({ ready: true })
      await expect(verifyAdminChat()).resolves.toEqual({ ready: true })
      hostAllowed = false
      await expect(verifyAgent({}, { authorizationBearer: agentRecord.token })).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
      await expect(verifyAdminChat()).rejects.toMatchObject({ code: 'EXECUTION_PROTECTION_UNAVAILABLE' })
    } finally {
      mm.processes.clear(); mm.runtimeBearers.clear(); mm.modules.clear()
      await mm.stop()
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it('returns a live fail-closed verifier when host verification rejects at startup and blocks business launch until valid', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-personal-failclosed-'))
    const marker = path.join(directory, 'business-ran')
    const entry = `node -e "require('node:fs').writeFileSync(${JSON.stringify(marker)},'ran');setInterval(()=>{},1000)"`
    const modules = [
      { module_id: 'test-memory', module_type: 'memory', entry, auto_start: false, start_priority: 2, skip_health_check: true },
    ]
    let hostError: Error | null = Object.assign(new Error('detached release'), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })
    const assertExecutionReady = resolvePersonalExecutionReadyCheck('/detached/releases/' + 'a'.repeat(64), directory, {
      selectedHostInstallation: () => {
        if (hostError) throw hostError
        return null
      },
    })
    expect(typeof assertExecutionReady).toBe('function')
    const mm = new ModuleManager({ port: 19998, modules, shutdown_timeout: 0.1 }, directory, { transport: 'ipc', assertExecutionReady }) as any
    mm.modules.set('test-memory', { ...modules[0], status: 'stopped', port: 19882 })
    const agentChild = { exitCode: null as number | null, signalCode: null as string | null }
    const agentRecord = { token: 'agent-token', child: agentChild, revoked: false }
    mm.runtimeBearers.set('crabot-agent', agentRecord)
    mm.processes.set('crabot-agent', agentChild)
    const verifyAgent = mm.methodHandlers.get('verify_execution_ready')
    try {
      await expect(mm.startModuleProcess('test-memory')).rejects.toMatchObject({ code: 'CRABOT_EXECUTION_UNAVAILABLE' })
      expect(mm.processes.has('test-memory')).toBe(false)
      expect(fs.existsSync(marker)).toBe(false)
      await expect(verifyAgent({}, { authorizationBearer: agentRecord.token })).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
      hostError = null
      await expect(verifyAgent({}, { authorizationBearer: agentRecord.token })).resolves.toEqual({ ready: true })
    } finally {
      mm.processes.clear(); mm.runtimeBearers.clear()
      await mm.stop()
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})
