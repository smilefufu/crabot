import { describe, it, expect, vi } from 'vitest'
import { spawn } from 'child_process'
import { detectLanguage, LSP_CONFIGS } from '../../src/lsp/configs'
import { createLSPClient } from '../../src/lsp/lsp-client'
import * as protection from '../../src/engine/execution-protection'

vi.mock('child_process', () => ({ spawn: vi.fn() }))

it('refuses a local language server before starting its executable', async () => {
  const gate = vi.spyOn(protection, 'assertHostExecutionAllowed').mockImplementation(() => { throw Error('execution protection denied') })
  try {
    const client = createLSPClient('typescript', LSP_CONFIGS.typescript)
    await expect(client.initialize('/workspace')).rejects.toThrow('execution protection denied')
    expect(spawn).not.toHaveBeenCalled()
  } finally {
    gate.mockRestore()
  }
})

describe('detectLanguage', () => {
  it('detects TypeScript', () => {
    expect(detectLanguage('/src/foo.ts')).toBe('typescript')
    expect(detectLanguage('/src/foo.tsx')).toBe('typescript')
    expect(detectLanguage('/src/foo.js')).toBe('typescript')
  })

  it('detects Python', () => {
    expect(detectLanguage('/src/foo.py')).toBe('python')
  })

  it('detects Rust', () => {
    expect(detectLanguage('/src/foo.rs')).toBe('rust')
  })

  it('detects Go', () => {
    expect(detectLanguage('/src/foo.go')).toBe('go')
  })

  it('returns undefined for unknown extension', () => {
    expect(detectLanguage('/src/foo.rb')).toBeUndefined()
    expect(detectLanguage('/src/foo.md')).toBeUndefined()
  })
})
