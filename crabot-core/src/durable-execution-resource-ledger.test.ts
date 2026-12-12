import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DurableExecutionResourceLedger } from './durable-execution-resource-ledger.js'

const roots: string[] = []
const amount = (memory_bytes = 100, pids = 1) => ({ memory_bytes, pids })
const owner = { instance_id: 'a', runtime_id: 'runtime-one' }
function fixture(maxBytes = 8192) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crabot-resource-journal-')))
  roots.push(directory);fs.chmodSync(directory,0o700)
  const file = path.join(directory,'resource-commitments.json')
  const open = () => new DurableExecutionResourceLedger(directory, amount(1000,10),new Map([['a',amount(1000,10)]]),maxBytes)
  DurableExecutionResourceLedger.initialize(directory)
  return { directory,file,open, ledger:open(), disk:()=>JSON.parse(fs.readFileSync(file,'utf8')) }
}
function reserve(ledger: DurableExecutionResourceLedger, name = 'one') {
  const result=ledger.reserve(owner,name,amount())
  if(result.status!=='reserved')throw new Error('Expected reservation')
  return result.commitment
}

afterEach(() => {
  vi.restoreAllMocks()
  for(const root of roots.splice(0))fs.rmSync(root,{recursive:true,force:true})
})

describe.skipIf(process.platform==='win32')('durable resource commitments', () => {
  it('durably keeps fixed bases through task return and rejects recovery with a different base inventory', () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-baseline-journal-')))
    roots.push(directory);fs.chmodSync(directory, 0o700)
    const base = [{ baseline_id: 'slot-a', instance_id: 'a', resources: amount(100, 2) }]
    const open = (configured = base) => new DurableExecutionResourceLedger(directory, amount(1000, 10),
      new Map([['a', amount(1000, 10)]]), 8192, configured)
    DurableExecutionResourceLedger.initialize(directory, base)
    const ledger = open(), task = reserve(ledger)
    ledger.commit(task)
    expect(open().used()).toEqual(amount(200, 3))
    ledger.release(task, 'stopped')
    const disk = JSON.parse(fs.readFileSync(path.join(directory, 'resource-commitments.json'), 'utf8'))
    expect(disk).toEqual({ version: 3, baselines: base, pool_baselines: [], leases: [], commitments: [] })
    expect(open().used()).toEqual(amount(100, 2))
    expect(() => open([])).toThrow()
    expect(() => open([{ ...base[0], resources: amount(99, 2) }])).toThrow()
  })

  it('persists both reservation and commit before returning, then restores unknown until verified release', () => {
    const { ledger,disk,open,file }=fixture()
    const first=reserve(ledger)
    expect(disk().commitments[0].state).toBe('reserved')
    expect(fs.statSync(file).mode&0o777).toBe(0o600)
    ledger.commit(first)
    expect(disk().commitments[0].state).toBe('committed')
    const restored=open()
    expect(restored.snapshot().commitments[0].state).toBe('unknown')
    expect(restored.used()).toEqual(amount())
    expect(()=>restored.release(first,'not_dispatched')).toThrow()
    restored.release(first,'stopped')
    expect(open().used()).toEqual(amount(0,0))
  })

  it('does not lose concurrent mutations from multiple workers', async () => {
    const {ledger,disk}=fixture()
    await Promise.all(Array.from({length:10},(_,i)=>Promise.resolve().then(()=>reserve(ledger,String(i)))))
    expect(disk().commitments).toHaveLength(10)
    expect(ledger.used()).toEqual(amount(1000,10))
  })

  it('freezes new allocation on write failure and does not silently unfreeze after storage recovers', () => {
    const {ledger,open}=fixture()
    const call=reserve(ledger)
    const spy=vi.spyOn(fs,'writeFileSync').mockImplementationOnce(()=>{throw Object.assign(new Error('disk full'),{code:'ENOSPC'})})
    expect(()=>ledger.commit(call)).toThrow('admission is blocked')
    expect(ledger.persistenceBlocked).toBe(true)
    spy.mockRestore()
    expect(()=>reserve(ledger,'next')).toThrow('admission is blocked')
    expect(()=>ledger.commit(call)).toThrow('admission is blocked')
    expect(open().snapshot().commitments[0].state).toBe('unknown')
    ledger.release(call,'stopped')
    expect(ledger.persistenceBlocked).toBe(true)
    expect(open().used()).toEqual(amount(0,0))
  })

  it.each(['file-sync','rename','directory-sync'])('retains conservative recovery evidence when atomic commit fails at %s', stage => {
    const {ledger,open,directory,disk}=fixture()
    const call=reserve(ledger)
    if(stage==='rename')vi.spyOn(fs,'renameSync').mockImplementationOnce(()=>{throw new Error('injected rename failure')})
    else {
      const sync=fs.fsyncSync
      let count=0
      vi.spyOn(fs,'fsyncSync').mockImplementation(fd=>{
        count++
        if(count===(stage==='file-sync'?1:2))throw new Error('injected fsync failure')
        return sync(fd)
      })
    }
    expect(()=>ledger.commit(call)).toThrow('admission is blocked')
    vi.restoreAllMocks()
    expect(ledger.persistenceBlocked).toBe(true)
    expect(open().used()).toEqual(amount())
    expect(open().snapshot().commitments[0].state).toBe('unknown')
    expect(['reserved','committed']).toContain(disk().commitments[0].state)
    expect(fs.readdirSync(directory).filter(name=>name.endsWith('.tmp'))).toEqual([])
  })

  it('retains the old on-disk commitment if a confirmed release cannot be persisted', () => {
    const {ledger,open}=fixture(),call=reserve(ledger)
    ledger.commit(call)
    vi.spyOn(fs,'renameSync').mockImplementationOnce(()=>{throw new Error('injected rename failure')})
    expect(()=>ledger.release(call,'stopped')).toThrow('admission is blocked')
    expect(()=>reserve(ledger,'replacement')).toThrow('admission is blocked')
    vi.restoreAllMocks()
    expect(open().used()).toEqual(amount())
  })

  it('does not initialize an empty journal on missing or corrupt recovery data', () => {
    const {file,open,directory}=fixture()
    fs.writeFileSync(file,'{broken-private-json')
    expect(()=>open()).toThrow()
    expect(fs.readFileSync(file,'utf8')).toBe('{broken-private-json')
    expect(()=>DurableExecutionResourceLedger.initialize(directory)).toThrow()
    fs.unlinkSync(file)
    expect(()=>open()).toThrow()
    expect(fs.existsSync(file)).toBe(false)
  })

  it('blocks if the active journal disappears instead of replacing it with an empty ledger', () => {
    const {ledger,file}=fixture()
    fs.unlinkSync(file)
    expect(()=>reserve(ledger)).toThrow('admission is blocked')
    expect(ledger.persistenceBlocked).toBe(true)
    expect(fs.existsSync(file)).toBe(false)
  })

  it('does not overwrite externally changed records from an old in-memory snapshot', () => {
    const {ledger,file}=fixture()
    reserve(ledger)
    const changed=JSON.stringify({version:1,commitments:[]})
    fs.writeFileSync(file,changed)
    expect(()=>reserve(ledger,'second')).toThrow('admission is blocked')
    expect(ledger.persistenceBlocked).toBe(true)
    expect(fs.readFileSync(file,'utf8')).toBe(changed)
  })

  it('refuses symlinked or publicly readable journal files', () => {
    const {file,directory,open}=fixture(),old=path.join(directory,'original.json')
    fs.renameSync(file,old);fs.symlinkSync(old,file)
    expect(()=>open()).toThrow()
    fs.unlinkSync(file);fs.renameSync(old,file);fs.chmodSync(file,0o644)
    expect(()=>open()).toThrow()
  })

  it('refuses aliases, hard-linked records and unsafe directory permissions', () => {
    const {file,directory,open}=fixture()
    fs.linkSync(file,path.join(directory,'alias.json'))
    expect(()=>open()).toThrow()
    fs.unlinkSync(path.join(directory,'alias.json'));fs.chmodSync(directory,0o755)
    expect(()=>open()).toThrow()
    fs.chmodSync(directory,0o700)
    const alias=path.join(directory,'directory-link');fs.symlinkSync(directory,alias)
    expect(()=>new DurableExecutionResourceLedger(alias,amount(),new Map([['a',amount()]]),8192)).toThrow()
  })

  it('rejects a private leaf beneath a writable, non-sticky ancestor', () => {
    const {directory}=fixture(),leaf=path.join(directory,'leaf')
    fs.mkdirSync(leaf,0o700);fs.chmodSync(directory,0o777)
    expect(()=>DurableExecutionResourceLedger.initialize(leaf)).toThrow('untrusted ancestor')
    fs.chmodSync(directory,0o700)
  })

  it('bounds both loading and growing the journal', () => {
    const {ledger,open,file}=fixture(100)
    expect(()=>reserve(ledger)).toThrow('admission is blocked')
    expect(ledger.persistenceBlocked).toBe(true)
    fs.writeFileSync(file,'x'.repeat(101))
    expect(()=>open()).toThrow('byte limit')
  })
})
