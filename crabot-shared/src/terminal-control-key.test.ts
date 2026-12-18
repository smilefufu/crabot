import assert from 'node:assert/strict'
import test from 'node:test'
import { isTerminalControlKey } from './terminal-control-key.js'

test('isTerminalControlKey accepts bounded control keys and rejects shell fragments or out-of-range keys', () => {
  for (const valid of ['Tab', 'Escape', '1', 'Enter', 'C-c', 'f12', 'M-x', '\x03']) {
    assert.equal(isTerminalControlKey(valid), true)
  }
  for (const invalid of ['', 'open a file', '-t', '\x1b', 'F25', 'space bar', 123, null]) {
    assert.equal(isTerminalControlKey(invalid), false)
  }
})
