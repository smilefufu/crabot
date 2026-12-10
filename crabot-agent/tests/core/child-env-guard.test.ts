import { describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import ts from 'typescript'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { CODEX_ADMIN_PROVIDER_KEY_ENV } from 'crabot-shared/dist/agent-worker-terminal.js'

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
      // buildChildEnv（Slice 0 bearer-scrub 基线）都是受认可的 env helper。
      // This sealed Work entrypoint has a stricter fixed environment, exercised below; it never launches on the host.
      if (path.relative(root, file).split(path.sep).join('/') !== 'workers/codex/managed-app-server-main.ts') {
        expect(source, path.relative(root, file)).toMatch(/buildChildEnv|buildMcpChildEnv|buildScrubbedChildEnv/)
      }
      expect(source, path.relative(root, file)).not.toMatch(/env:\s*process\.env/)
      expect(source, path.relative(root, file)).not.toMatch(/env:\s*\{\s*\.\.\.process\.env/)
      expect(source, path.relative(root, file)).not.toMatch(/const\s+\w*Env\s*=\s*\{\s*\.\.\.process\.env/)
    }
  })

  it('passes only the Work contract environment to Codex, excluding host credentials and preload hooks', async () => {
    const source = await fs.readFile(path.resolve('src/workers/codex/managed-app-server-main.ts'), 'utf8')
    const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
    const nativeRequire = createRequire(import.meta.url), spawn = vi.fn(() => ({ pid: 123 }))
    const module = { exports: {} as { launch?: () => unknown } }
    const require = (name: string) => {
      if (name === 'node:child_process') return { spawn }
      if (name === 'node:fs') return {
        statSync: () => ({ uid: 1001, mode: 0o40700, isDirectory: () => true }),
        realpathSync: (file: string) => file,
        readFileSync: (file: string) => {
          if (file === '/proc/self/status') return 'NoNewPrivs:\t1\nCapEff:\t0000000000000000\n'
          if (file === '/proc/self/attr/current') return 'crabot-sandbox-v1 (enforce)\n'
          throw new Error('Unexpected Work proof read: ' + file)
        },
      }
      if (name === 'crabot-shared/dist/agent-worker-terminal.js') return { CODEX_ADMIN_PROVIDER_KEY_ENV, managedWorkerExecutable: () => '/fixed/codex' }
      return nativeRequire(name)
    }
    runInNewContext(code + '\nmodule.exports.launch = launchFixedCodex;', { module, exports: module.exports, require, Buffer,
      process: { platform: 'linux', getuid: () => 1001, cwd: () => '/workspace', execPath: '/opt/crabot-runtime/bin/node', env: {
        [CODEX_ADMIN_PROVIDER_KEY_ENV]: 'fixture-provider-key', NODE_OPTIONS: '--require=/host/preload',
        CRABOT_MODULE_RUNTIME_BEARER: 'host-credential', AWS_SESSION_TOKEN: 'host-cloud-token', HOME: '/host/home', PATH: '/host/bin',
      } } })
    module.exports.launch!()
    expect(spawn).toHaveBeenCalledOnce()
    expect(spawn).toHaveBeenCalledWith('/fixed/codex', ['app-server'], {
      cwd: '/workspace', stdio: ['pipe', 'pipe', 'pipe'], env: {
        HOME: '/run/crabot-worker', CODEX_HOME: '/run/crabot-worker/.codex',
        PATH: '/opt/crabot-runtime/bin:/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', CRABOT_ACTOR: 'agent',
        CRABOT_CLI_EVENTS_FILE: '/run/crabot-worker/.codex/events-cli.jsonl', [CODEX_ADMIN_PROVIDER_KEY_ENV]: 'fixture-provider-key',
      },
    })
  })
})
