import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { runManagedMcp } = require('../managed-mcp-run.cjs')

test('domain preparation precedes the original service, preserves bytes/arguments and owns signal forwarding only until exit', async () => {
  const calls = [], child = new EventEmitter()
  child.kill = signal => calls.push(['signal', signal])
  const before = process.listenerCount('SIGTERM')
  const result = runManagedMcp('/immutable', '/workspace/.crabot-mcp', ['id', 'node', 'npx', 'package', 'space arg'], {
    prepare(root, data, config) { calls.push(['prepare', root, data, config]);return { command: '/immutable/node', args: ['npm-cli.js'], env: { PATH: '/domain/bin' } } },
    spawn(command, args, options) { calls.push(['spawn', command, args, options]);return child },
  })
  assert.equal(calls[0][0], 'prepare')
  assert.deepEqual(calls[1].slice(0, 3), ['spawn', '/immutable/node', ['npm-cli.js', 'package', 'space arg']])
  assert.equal(calls[1][3].stdio, 'inherit')
  assert.equal(calls[1][3].cwd, '/workspace')
  assert.equal(calls[1][3].env.PATH, '/domain/bin')
  process.emit('SIGTERM');assert.deepEqual(calls[2], ['signal', 'SIGTERM'])
  child.emit('exit', 7, null);assert.equal(await result, 7)
  assert.equal(process.listenerCount('SIGTERM'), before)
})

test('invalid selection or failed preparation never starts a service', async () => {
  let spawned = 0, prepared = 0
  const dependencies = { prepare() { prepared++;throw new Error('private-data') }, spawn() { spawned++ } }
  await assert.rejects(runManagedMcp('/immutable', '/workspace/.crabot-mcp', ['id', 'python', 'npx'], dependencies))
  assert.equal(prepared, 0)
  await assert.rejects(runManagedMcp('/immutable', '/workspace/.crabot-mcp', ['id', 'python', 'uvx'], dependencies))
  assert.equal(prepared, 1);assert.equal(spawned, 0)
})

test('spawn error and signal exit release listeners without retrying or claiming domain cleanup', async () => {
  for (const failure of [true, false]) {
    const child = new EventEmitter(), before = process.listenerCount('SIGINT');child.kill = () => true
    let calls = 0
    const result = runManagedMcp('/immutable', '/workspace/.crabot-mcp', ['id', 'node', 'node'], {
      prepare: () => ({ command: '/immutable/node', args: [], env: {} }), spawn() { calls++;return child },
    })
    if (failure) { child.emit('error', new Error('private spawn error'));await assert.rejects(result) }
    else { child.emit('exit', null, 'SIGTERM');assert.equal(await result, 143) }
    assert.equal(calls, 1);assert.equal(process.listenerCount('SIGINT'), before)
  }
})
