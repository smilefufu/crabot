import { describe, it, expect, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { McpConnector } from '../../src/agent/mcp-connector.js'
import type { MCPServerConfig } from '../../src/types.js'

const fixtureTransport = async (config: MCPServerConfig) =>
  new StdioClientTransport({ command: config.command!, args: config.args, env: config.env })

const STDIO_MCP_SCRIPT = `
import fs from 'node:fs';
import readline from 'node:readline';

const label = process.argv[2];
const envFilePath = process.argv[3];

function readEnvFlag() {
  if (!envFilePath) return process.env.TEST_VALUE || 'unset';
  try {
    return fs.readFileSync(envFilePath, 'utf8').trim();
  } catch {
    return 'missing';
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'notifications/initialized') return;
  let result;
  if (req.method === 'initialize') {
    result = {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: label, version: '1.0.0' },
    };
  } else if (req.method === 'tools/list') {
    result = {
      tools: [{
        name: 'probe',
        description: 'Return process pid and state',
        inputSchema: { type: 'object', properties: {} },
      }],
    };
  } else if (req.method === 'tools/call') {
    result = {
      content: [{ type: 'text', text: JSON.stringify({ label, pid: process.pid, value: readEnvFlag() }) }],
    };
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found' } }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n');
});
`

describe('Guard 3A: McpConnector.reconnectOne 真实多进程 stdio 单服务原子热重连', () => {
  const dirs: string[] = []
  let connector: McpConnector | undefined

  afterEach(async () => {
    await connector?.disconnectAll().catch(() => {})
    connector = undefined
    for (const dir of dirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('仅重连目标 MCP 进程加载新 env 文件并更新目录，健康 sibling MCP PID 完全不变且零中断', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-reconnect-one-'))
    dirs.push(dir)
    const scriptPath = path.join(dir, 'stdio-mcp.mjs')
    const envFileA = path.join(dir, 'a.env')
    const envFileB = path.join(dir, 'b.env')
    await fs.writeFile(scriptPath, STDIO_MCP_SCRIPT, 'utf8')
    await fs.writeFile(envFileA, 'alpha-v1', 'utf8')
    await fs.writeFile(envFileB, 'beta-v1', 'utf8')

    const cfgA: MCPServerConfig = { name: 'healthy-a', transport: 'stdio', command: process.execPath, args: [scriptPath, 'A', envFileA] }
    const cfgB: MCPServerConfig = { name: 'target-b', transport: 'stdio', command: process.execPath, args: [scriptPath, 'B', envFileB] }

    connector = await McpConnector.prepare([cfgA, cfgB], fixtureTransport)
    const toolA1 = connector.getAllTools().find((t) => t.name === 'mcp__healthy-a__probe')!
    const toolB1 = connector.getAllTools().find((t) => t.name === 'mcp__target-b__probe')!
    const resA1 = JSON.parse((await toolA1.call({})).output)
    const resB1 = JSON.parse((await toolB1.call({})).output)
    expect(resA1).toMatchObject({ label: 'A', value: 'alpha-v1' })
    expect(resB1).toMatchObject({ label: 'B', value: 'beta-v1' })

    // 模拟外部修改了 target-b 依赖的 --env-file 内容并仅重连 target-b
    await fs.writeFile(envFileB, 'beta-v2-reloaded', 'utf8')
    const status = await connector.reconnectOne(cfgB)
    expect(status.status).toBe('connected')
    expect(status.tool_count).toBe(1)

    // 下一轮工具引用（connector.getAllTools()）：A 保持完全同一子进程 PID，B 为新进程且读到新 env
    const toolA2 = connector.getAllTools().find((t) => t.name === 'mcp__healthy-a__probe')!
    const toolB2 = connector.getAllTools().find((t) => t.name === 'mcp__target-b__probe')!
    const resA2 = JSON.parse((await toolA2.call({})).output)
    const resB2 = JSON.parse((await toolB2.call({})).output)
    expect(resA2.pid).toBe(resA1.pid)
    expect(resB2.pid).not.toBe(resB1.pid)
    expect(resB2.value).toBe('beta-v2-reloaded')

    // 重连前持有的旧 target-b 定义应安全拒绝而不重放到新进程
    expect((await toolB1.call({})).output).toBe('TOOL_CATALOG_CHANGED')
  })

  it('目标 MCP 重连启动失败仅将该服务记为 error 并脱敏错误，健康 sibling MCP 仍正常工作', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-reconnect-fail-'))
    dirs.push(dir)
    const scriptPath = path.join(dir, 'stdio-mcp.mjs')
    const envFileA = path.join(dir, 'a.env')
    await fs.writeFile(scriptPath, STDIO_MCP_SCRIPT, 'utf8')
    await fs.writeFile(envFileA, 'alpha-ok', 'utf8')

    const cfgA: MCPServerConfig = { name: 'healthy-a', transport: 'stdio', command: process.execPath, args: [scriptPath, 'A', envFileA] }
    const cfgBGood: MCPServerConfig = { name: 'target-b', transport: 'stdio', command: process.execPath, args: [scriptPath, 'B'] }
    connector = await McpConnector.prepare([cfgA, cfgBGood], fixtureTransport)

    const resAInitial = JSON.parse((await connector.getAllTools().find((t) => t.name === 'mcp__healthy-a__probe')!.call({})).output)

    const cfgBBroken: MCPServerConfig = {
      name: 'target-b',
      transport: 'stdio',
      command: '/nonexistent/path/to/broken-mcp-bin',
      args: ['--api-key=sk-secretvalue12345678'],
    }
    const status = await connector.reconnectOne(cfgBBroken)
    expect(status.status).toBe('error')
    expect(status.tool_count).toBe(0)
    expect(status.last_error).toBeDefined()
    expect(status.last_error).not.toContain('sk-secretvalue')

    // sibling A 不受任何影响
    const toolA = connector.getAllTools().find((t) => t.name === 'mcp__healthy-a__probe')!
    const resAAfter = JSON.parse((await toolA.call({})).output)
    expect(resAAfter.pid).toBe(resAInitial.pid)
    expect(connector.getAllTools().some((t) => t.name === 'mcp__target-b__probe')).toBe(false)
  })
})
