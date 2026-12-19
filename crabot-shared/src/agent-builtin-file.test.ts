import test from 'node:test'
import assert from 'node:assert/strict'
import * as files from './agent-builtin-file.js'
import { isSensitiveRpcCall } from './module-base.js'

const id = 'f4e395ae-0cf7-462b-8885-183e134575c7'
const prepare = { operation: 'prepare', attempt_id: id, input_sha256: 'a'.repeat(64), stdin_bytes: 3,
  task_workspace: { layout: 'default_task', worker_id: 'w-' + id, device: '2', inode: '3' } }

test('Git only accepts a one-shot inspection on the existing sensitive task binding', () => {
  const git = { ...prepare, inspection: 'workspace_git' }
  assert.equal(isSensitiveRpcCall('agent_builtin_file', git), true)
  for (const valid of [git, prepare, { ...prepare, incarnation_id: id }]) {
    assert.deepEqual(files.parseAgentBuiltinFileRequest(valid), valid)
  }
  for (const extra of [{ incarnation_id: id }, { inspection: 'git' }, { inspection: undefined },
    { task_workspace: { ...prepare.task_workspace, path: '/' } }, { argv: [] }, { env: {} }]) {
    assert.throws(() => files.parseAgentBuiltinFileRequest({ ...git, ...extra }), { code: 'INVALID_PARAMS' })
  }
})

test('Git input is only a known full object ID or the absence of an original HEAD', () => {
  for (const value of [{}, { head: null }, { head: 'a'.repeat(40) }, { head: '0'.repeat(64) }]) {
    assert.deepEqual(files.parseWorkspaceGitInput(JSON.stringify(value) + '\n'), value)
  }
  for (const value of ['{"head":"HEAD"}', '{"head":"--help"}', '{"head":null,"head":null}', '{}\n',
    '{"head":null,"ref":"main"}', '{"path":"/"}', '{"cmd":"status"}', 'null', '[]', JSON.stringify({ head: 'a'.repeat(41) })]) {
    assert.throws(() => files.parseWorkspaceGitInput(value + '\n'), { code: 'INVALID_PARAMS' })
  }
})
