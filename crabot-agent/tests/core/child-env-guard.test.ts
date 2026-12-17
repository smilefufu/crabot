import { describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import ts from 'typescript'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'

async function sourceFiles(root: string): Promise<string[]> {
  const files: string[] = []
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    const target = path.join(root, entry.name)
    if (entry.isDirectory()) files.push(...await sourceFiles(target))
    else if (entry.isFile() && entry.name.endsWith('.ts')) files.push(target)
  }
  return files
}

function importsChildLauncher(source: string): boolean {
  const file = ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest)
  return file.statements.some(statement => {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)
      || !['child_process', 'node:child_process'].includes(statement.moduleSpecifier.text)) return false
    const clause = statement.importClause
    if (!clause || clause.isTypeOnly) return false
    if (clause.name || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) return true
    return clause.namedBindings.elements.some(binding => !binding.isTypeOnly && (binding.propertyName ?? binding.name).text !== 'ChildProcess')
  })
}

describe('Agent child environment guard', () => {
  it('distinguishes process observation from imports that can launch children', () => {
    expect(importsChildLauncher("import { ChildProcess } from 'node:child_process'")).toBe(false)
    expect(importsChildLauncher("import type { SpawnOptions } from 'node:child_process'")).toBe(false)
    for (const bindings of ['{ spawn }', '{ ChildProcess, execFile as run }', '* as childProcess', 'childProcess']) {
      expect(importsChildLauncher(`import ${bindings} from 'node:child_process'`)).toBe(true)
    }
  })
  it('requires host launchers to use the scrubbed environment helper and rejects broad inheritance everywhere', async () => {
    const root = path.resolve('src')
    for (const file of await sourceFiles(root)) {
      const source = await fs.readFile(file, 'utf8')
      if (!importsChildLauncher(source)) continue
      // P6-B：buildScrubbedChildEnv（worker/installer/setup 的强 allowlist 版）与
      // buildChildEnv（Slice 0 bearer-scrub 基线）都是受认可的 env helper，
      // 另有零继承常量 env: { LANG: 'C' }（如 sysctl 查询）。
      expect(source, path.relative(root, file)).toMatch(/buildChildEnv|buildMcpChildEnv|buildScrubbedChildEnv|env:\s*\{\s*LANG:\s*'C'\s*\}/)
      expect(source, path.relative(root, file)).not.toMatch(/env:\s*process\.env/)
      expect(source, path.relative(root, file)).not.toMatch(/env:\s*\{\s*\.\.\.process\.env/)
      expect(source, path.relative(root, file)).not.toMatch(/const\s+\w*Env\s*=\s*\{\s*\.\.\.process\.env/)
    }
  })
})
