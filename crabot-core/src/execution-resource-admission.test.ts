import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionResourceLedger } from './execution-resource-ledger.js'
import { ExecutionResourceAdmission } from './execution-resource-admission.js'

const owner = (instance_id: string, runtime_id = 'one') => ({ instance_id, runtime_id })
const resources = (memory_bytes = 100, pids = 1) => ({ memory_bytes, pids })
function setup(capacity = 100, queueLimit = 1000, perInstance = 1000, instances = ['a', 'b']) {
  const ledger = new ExecutionResourceLedger(resources(capacity, 1000), new Map(instances.map(name => [name, resources(capacity, 1000)])))
  const queue = new ExecutionResourceAdmission(ledger, queueLimit, perInstance)
  return { ledger, queue, get: (instance: string, execution: string, amount = 100, signal?: AbortSignal) =>
    queue.acquire(owner(instance), execution, resources(amount), 10000, signal) }
}

afterEach(() => vi.useRealTimers())

describe('resource-based parallel admission', () => {
  it('revalidates the original per-request allocator only when its fair turn arrives, without borrowing the default authority',async()=>{
    const {ledger,queue,get}=setup(),blocker=await get('a','blocker')
    let current=true
    const reserve=vi.fn((owner,execution,amount)=>{
      if(!current)throw new Error('Original Core disconnected')
      return ledger.reserve(owner,execution,amount)
    })
    const waiting=queue.acquire(owner('a'),'old',resources(),10000,undefined,{reserve})
    const refused=expect(waiting).rejects.toThrow('Original Core disconnected')
    const sibling=get('b','sibling')
    await Promise.resolve();expect(ledger.snapshot().commitments).toHaveLength(1)
    current=false;ledger.release(blocker,'not_dispatched');queue.notifyCapacityChanged()
    await refused;expect((await sibling).execution_id).toBe('sibling')
    expect(ledger.snapshot().commitments.map(c=>c.execution_id)).toEqual(['sibling']);queue.close()
  })

  it('allows parallel work with resources and retains a finite wait when exhausted', async () => {
    const { ledger, queue, get } = setup(300)
    const [one, two, three] = await Promise.all([get('a','one'),get('a','two'),get('b','three')])
    let entered = false
    const waiting = get('b','four').then(value => { entered = true; return value })
    await Promise.resolve();await Promise.resolve()
    expect(entered).toBe(false)
    ledger.release(one,'not_dispatched');queue.notifyCapacityChanged()
    const four = await waiting
    expect(ledger.used()).toEqual(resources(300,3))
    for (const value of [two,three,four]) ledger.release(value,'not_dispatched')
    queue.close()
  })

  it('gives another instance a turn even when the first submits many requests', async () => {
    const { ledger, queue, get } = setup()
    const blocker = await get('a','blocker')
    const order: string[] = [], granted: any[] = []
    const requests = [get('a','a1'),get('a','a2'),get('a','a3'),get('b','b1'),get('b','b2')]
      .map(promise => promise.then(value => { order.push(value.execution_id); granted.push(value); return value }))
    ledger.release(blocker,'not_dispatched');queue.notifyCapacityChanged()
    for (let n=0;n<5;n++) {
      await vi.waitFor(() => expect(granted.length).toBe(n+1))
      ledger.release(granted[n],'not_dispatched');queue.notifyCapacityChanged()
    }
    await Promise.all(requests)
    expect(order).toEqual(['a1','b1','a2','b2','a3'])
    queue.close()
  })

  it('does not treat a cancelled in-flight call as spare capacity', async () => {
    const { ledger, queue, get } = setup()
    const running = await get('a','running')
    ledger.commit(running);ledger.markUnknown(running)
    let entered = false
    const next = get('b','next').then(value => { entered=true;return value })
    queue.notifyCapacityChanged();await Promise.resolve();await Promise.resolve()
    expect(entered).toBe(false)
    expect(() => ledger.release(running,'not_dispatched')).toThrow()
    ledger.release(running,'stopped');queue.notifyCapacityChanged()
    expect((await next).owner.instance_id).toBe('b')
    queue.close()
  })

  it('cancels queued work without creating an execution reservation', async () => {
    const { ledger, queue, get } = setup()
    await get('a','running')
    const abort = new AbortController(), waiting = get('b','cancelled',100,abort.signal)
    const rejected = expect(waiting).rejects.toThrow('cancelled')
    abort.abort();await rejected
    expect(ledger.snapshot().commitments.map(item=>item.execution_id)).toEqual(['running'])
    queue.close()
  })

  it('bounds total and per-instance queue length without allocating a second budget', async () => {
    const { ledger, queue, get } = setup(100,2,1)
    await get('a','running')
    const first=get('a','waiting'), second=get('b','waiting')
    const firstClosed=expect(first).rejects.toThrow('closed'), secondClosed=expect(second).rejects.toThrow('closed')
    await expect(get('a','overflow')).rejects.toThrow('queue is full')
    await expect(get('b','overflow')).rejects.toThrow('queue is full')
    expect(ledger.used()).toEqual(resources())
    queue.close();await Promise.all([firstClosed,secondClosed])
  })

  it('expires a wait and never replays it when capacity returns', async () => {
    vi.useFakeTimers()
    const { ledger, queue, get } = setup()
    const blocker=await get('a','running')
    const waiting=queue.acquire(owner('b'),'expired',resources(),100)
    const rejected=expect(waiting).rejects.toThrow('timed out')
    await vi.advanceTimersByTimeAsync(101);await rejected
    ledger.release(blocker,'not_dispatched');queue.notifyCapacityChanged();await Promise.resolve()
    expect(ledger.used()).toEqual(resources(0,0))
    queue.close()
  })

  it('cancels only the original runtime queue and retains its in-flight commitments', async () => {
    const { ledger, queue, get } = setup()
    const old=await get('a','running')
    const waiting=get('a','old-pending'), rejected=expect(waiting).rejects.toThrow('no longer current')
    const replacement=queue.acquire(owner('a','replacement'),'new-pending',resources(),10000)
    queue.cancelOwner(owner('a'));await rejected
    expect(ledger.used()).toEqual(resources())
    ledger.release(old,'not_dispatched');queue.notifyCapacityChanged()
    expect((await replacement).owner.runtime_id).toBe('replacement')
    queue.close()
  })

  it('rejects duplicate and impossible requests without blocking other instances', async () => {
    const { ledger, queue, get } = setup()
    const blocker=await get('a','running')
    const first=get('a','waiting'), closeFirst=expect(first).rejects.toThrow('closed')
    await expect(get('a','waiting')).rejects.toThrow('already waiting')
    await expect(get('b','impossible',101)).rejects.toThrow('exceeds instance')
    ledger.release(blocker,'not_dispatched');queue.close();await closeFirst
  })

  it('simulates a 200-instance wakeup without admitting more than the finite pool', async () => {
    const instances=Array.from({length:200},(_,i)=>String(i)), {ledger,queue,get}=setup(300,300,2,instances)
    const results=instances.map(name=>get(name,'one').then(value=>({value}),error=>({error})))
    await Promise.resolve();await Promise.resolve()
    expect(ledger.snapshot().commitments).toHaveLength(3)
    expect(ledger.used()).toEqual(resources(300,3))
    queue.close()
    const completed=await Promise.all(results)
    expect(completed.filter(result=>'value' in result)).toHaveLength(3)
    expect(completed.filter(result=>'error' in result)).toHaveLength(197)
  })

  it.each([0,-1,Infinity,NaN,2147483648])('rejects an unbounded or invalid wait: %s', async value => {
    const {queue}=setup()
    await expect(queue.acquire(owner('a'),'bad',resources(),value)).rejects.toThrow('finite deadline')
    queue.close()
  })
})
