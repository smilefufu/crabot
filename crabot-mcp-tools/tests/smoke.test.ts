import { describe, it, expect } from 'vitest'
import * as tools from '../src/index'

describe('MCP Tools Package', () => {
  it('does not export the retired Git server', () => {
    expect(tools).not.toHaveProperty('createGitServer')
  })

  it('createComputerUseServer returns McpServer', () => {
    const server = tools.createComputerUseServer()
    expect(server).toBeDefined()
  })

  it('createLspServer returns McpServer', () => {
    const { server } = tools.createLspServer(process.cwd())
    expect(server).toBeDefined()
  })
})
