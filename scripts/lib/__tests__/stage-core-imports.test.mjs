import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { readExecutionRuntime } from '../execution-runtime.mjs'
import { readExecutionImages } from '../execution-images.mjs'

test('release verification requires LSP and rejects an old Git server left by incremental compilation', async t => {
  const stage = await fs.mkdtemp(join(tmpdir(), 'crabot-mcp-stage-'))
  t.after(() => fs.rm(stage, { recursive: true, force: true }))
  const verify = fileURLToPath(new URL('../../../.github/scripts/verify-release-payload.mjs', import.meta.url))
  const check = () => promisify(execFile)(process.execPath, [verify, stage], { cwd: stage, timeout: 10_000 })
  await assert.rejects(check(), { stderr: /crabot-mcp-tools\/dist\/lsp\/main\.js/ })
  for (const name of ['lsp', 'git']) {
    const dir = join(stage, 'crabot-mcp-tools', 'dist', name)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(join(dir, 'main.js'), '')
  }
  await assert.rejects(check(), { stderr: /Release still contains the retired server in crabot-mcp-tools\/dist\/git/ })
})

// A Windows DLL loaded by the staging parent cannot be overwritten by its
// compiler child. Exercise the actual transitive imports, not their spelling.
test('Core staging bootstrap does not load the native binary it still needs to build', async () => {
  const entry = new URL('../../desktop/stage-core.mjs', import.meta.url)
  const source = ts.createSourceFile(entry.pathname, await fs.readFile(entry, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const imports = source.statements.filter(ts.isImportDeclaration).map(statement => {
    const specifier = statement.moduleSpecifier.text
    const resolved = specifier.startsWith('.') ? new URL(specifier, entry).href : specifier
    return statement.getText(source).replace(statement.moduleSpecifier.getText(source), JSON.stringify(resolved))
  }).join('\n')
  const code = imports + `\nimport { createRequire } from 'node:module';
    const local = createRequire(${JSON.stringify(entry.href)});
    console.log(JSON.stringify({ native_loaded: Object.keys(local.cache).some(file => /crabot-native[.]node$/.test(file)) }));`
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', code], { timeout: 10_000 })
  assert.deepEqual(JSON.parse(stdout), { native_loaded: false })
})


test('Only the Linux build reads and verifies installed Linux execution payloads', async t => {
  const entry = new URL('../../desktop/stage-core.mjs', import.meta.url)
  const source = ts.createSourceFile(entry.pathname, await fs.readFile(entry, 'utf8'), ts.ScriptTarget.Latest, true)
  const declarations = source.statements.filter(statement => ts.isVariableStatement(statement)
    && ['execution', 'images'].includes(statement.declarationList.declarations[0].name.getText(source)))
  assert.equal(declarations.length, 2)
  // Run the staging entry's input selection and original readers without compiling a complete release.
  const selection = '(async () => {' + declarations.map(statement => statement.getText(source)).join('\n') + '\nreturn [execution, images]})()'
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'crabot-stage-backend-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const read = async platform => Array.from(await runInNewContext(selection, {
    root, process: { platform }, readExecutionRuntime, readExecutionImages,
  }))
  for (const platform of ['darwin', 'linux', 'win32']) assert.deepEqual(await read(platform), [null, null])

  const runtime = join(root, '.execution-runtime')
  await fs.mkdir(runtime)
  await fs.mkdir(join(root, '.execution-images'))
  for (const platform of ['darwin', 'win32']) assert.deepEqual(await read(platform), [null, null])
  await assert.rejects(read('linux'), { code: 'ENOENT', path: join(runtime, 'ready.json') })
  await fs.rmdir(runtime)
  for (const platform of ['darwin', 'win32']) assert.deepEqual(await read(platform), [null, null])
  await assert.rejects(read('linux'), { code: 'CRABOT_EXECUTION_INSTALL_UNVERIFIED' })
})

test('all three staged packages capture the catalogue with their own Node and payload', async () => {
  const entry = new URL('../../desktop/stage-core.mjs', import.meta.url)
  const source = ts.createSourceFile(entry.pathname, await fs.readFile(entry, 'utf8'), ts.ScriptTarget.Latest, true)
  const steps = source.statements.filter(ts.isTryStatement).flatMap(step => Array.from(step.tryBlock.statements))
  const capture = steps.filter(step => step.getText(source).includes('capture-builtin-mcp-catalog.mjs'))
  assert.equal(capture.length, 1)
  for (const platform of ['linux', 'darwin', 'win32']) {
    const calls = []
    await runInNewContext('(async () => {' + capture[0].getText(source) + '})()', {
      root: 'build', output: 'package', runtime: { executables: { node: 'bundled' } },
      path: { join }, process: { platform }, runBounded: (node, args, { cwd }) => calls.push([node, ...args, cwd]),
    })
    assert.deepEqual(calls, [['bundled', join('build', 'scripts/desktop/capture-builtin-mcp-catalog.mjs'),
      'package', join('package', 'builtin-mcp-catalog.json'), 'package']])
  }
})

test('sealed Core provides the managed host while advertised Channels remain npm-only', async () => {
  const strings = async (file, name) => {
    const source = ts.createSourceFile(file.pathname, await fs.readFile(file, 'utf8'), ts.ScriptTarget.Latest, true)
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement)) continue
      for (const declaration of statement.declarationList.declarations) {
        if (declaration.name.getText(source) === name && ts.isArrayLiteralExpression(declaration.initializer))
          return declaration.initializer.elements.map(value => value.text)
      }
    }
    assert.fail('Missing module inventory: ' + name)
  }
  const catalog = await fs.readFile(new URL('../../../crabot-admin/src/channel-catalog.ts', import.meta.url), 'utf8')
  const javascript = ts.transpileModule(catalog, { compilerOptions: { module: ts.ModuleKind.ES2022 } }).outputText
  const { CHANNEL_CATALOG } = await import('data:text/javascript;base64,' + Buffer.from(javascript).toString('base64'))
  assert.equal(CHANNEL_CATALOG.length, 6)
  const packaged = await strings(new URL('../../desktop/stage-core.mjs', import.meta.url), 'modules')
  assert.ok(packaged.includes('crabot-core'), 'The managed Channel host must ship with Core')
  for (const item of CHANNEL_CATALOG) assert.equal(packaged.includes(item.package_name), false, 'Channel must be installed from npm: ' + item.package_name)
})
