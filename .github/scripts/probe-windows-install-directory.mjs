// Actual native mkdir contract on a disposable Windows runner. No service starts.
import assert from 'node:assert/strict'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { promisify } from 'node:util'
import identity from '../../scripts/lib/process-identity.cjs'
assert.equal(process.platform, 'win32')
assert.equal(process.env.GITHUB_ACTIONS, 'true'); assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
const execute = promisify(execFile), helper = path.resolve('crabot-native/build/Release/crabot-install-directory.exe')
const icacls = path.join(process.env.SystemRoot, 'System32/icacls.exe')
await fs.mkdir('.desktop-build', { recursive: true })
const root = await fs.mkdtemp(path.resolve('.desktop-build/install-directory-'))
const run = target => execute(helper, [target], { timeout: 10000 })
const runCheck = target => execute(helper, [target, '--check-target'], { timeout: 10000 })
const readAcl = async target => (await execute(icacls, [target], { timeout: 10000 })).stdout
try {
  const direct = path.join(path.parse(root).root, 'Crabot-directory-proof-' + path.basename(root))
  await assert.rejects(fs.lstat(direct), { code: 'ENOENT' })
  await runCheck(direct)
  await assert.rejects(fs.lstat(direct), { code: 'ENOENT' }, '--check-target must not create missing targets')
  await fs.mkdir(direct); await fs.rmdir(direct) // Ordinary creation works with this same user and path.
  try { await run(direct); assert.equal(identity.isPrivateDirectory(direct), true) }
  finally { await fs.rm(direct, { recursive: true, force: true }) }
  const nested = path.join(path.parse(root).root, 'Crabot-nested-proof-' + path.basename(root), 'missing parent', '程序')
  try {
    await runCheck(nested)
    await assert.rejects(fs.lstat(path.dirname(path.dirname(nested))), { code: 'ENOENT' })
    await run(nested); assert.equal(identity.isPrivateDirectory(nested), true)
  }
  finally { await fs.rm(path.dirname(path.dirname(nested)), { recursive: true, force: true }) }

  const inherited = path.join(root, 'old plain mkdir'); await fs.mkdir(inherited)
  const previous = { owned: identity.isOwnedDirectory(inherited), data_acl: identity.isExistingDataDirectory(inherited) }
  await runCheck(inherited)
  await run(inherited)
  assert.equal(identity.isPrivateDirectory(inherited), true)

  const emptyUserBroad = path.join(root, 'empty-user-broad'); await fs.mkdir(emptyUserBroad)
  await execute(icacls, [emptyUserBroad, '/grant', '*S-1-5-11:(OI)(CI)(M)'], { timeout: 10000 })
  await runCheck(emptyUserBroad)
  await run(emptyUserBroad)
  assert.equal(identity.isPrivateDirectory(emptyUserBroad), true)

  const emptyAdminBroad = path.join(root, 'empty-admin-broad'); await fs.mkdir(emptyAdminBroad)
  await execute(icacls, [emptyAdminBroad, '/grant', '*S-1-5-11:(OI)(CI)(M)'], { timeout: 10000 })
  await execute(icacls, [emptyAdminBroad, '/setowner', '*S-1-5-32-544'], { timeout: 10000 })
  await runCheck(emptyAdminBroad)
  await run(emptyAdminBroad)
  assert.equal(identity.isPrivateDirectory(emptyAdminBroad), true)

  const selected = path.join(root, '中文 程序')
  await runCheck(selected)
  await assert.rejects(fs.lstat(selected), { code: 'ENOENT' })
  await run(selected)
  assert.equal(identity.isPrivateDirectory(selected), true)
  assert.equal(identity.isExistingDataDirectory(selected), true)

  const empty = path.join(root, 'selected empty'); identity.createPrivateDirectory(empty); await run(empty)
  assert.equal(identity.isPrivateDirectory(empty), true)

  const administrators = path.join(root, 'administrator-owned writable empty')
  identity.createPrivateDirectory(administrators)
  await execute(icacls, [administrators, '/setowner', '*S-1-5-32-544'], { timeout: 10000 })
  assert.equal(identity.isOwnedDirectory(administrators), true, 'current user can manage this directory under the existing product rule')
  await run(administrators)
  assert.equal(identity.isPrivateDirectory(administrators), true)
  await fs.writeFile(path.join(administrators, 'desktop-installation.json'), '{}')
  await fs.writeFile(path.join(administrators, 'keep.txt'), 'keep existing ACL and contents')
  await execute(icacls, [administrators, '/setowner', '*S-1-5-32-544'], { timeout: 10000 })
  const administratorBefore = await fs.stat(administrators, { bigint: true })
  await runCheck(administrators)
  await run(administrators)
  assert.equal((await fs.stat(administrators, { bigint: true })).ino, administratorBefore.ino)
  assert.equal(await fs.readFile(path.join(administrators, 'keep.txt'), 'utf8'), 'keep existing ACL and contents')

  await fs.writeFile(path.join(selected, 'desktop-installation.json'), '{}')
  await fs.writeFile(path.join(selected, 'preserve.txt'), 'existing installation and data stay')
  const before = await fs.stat(selected, { bigint: true })
  await runCheck(selected)
  await run(selected)
  const after = await fs.stat(selected, { bigint: true })
  assert.equal(after.ino, before.ino); assert.equal(after.dev, before.dev)
  assert.equal(identity.isPrivateDirectory(selected), true)
  assert.equal(await fs.readFile(path.join(selected, 'preserve.txt'), 'utf8'), 'existing installation and data stay')

  const unknown = path.join(root, 'unknown-nonempty')
  identity.createPrivateDirectory(unknown)
  await fs.writeFile(path.join(unknown, 'random.txt'), 'keep user file')
  const unknownAcl = await readAcl(unknown)
  await assert.rejects(runCheck(unknown), error => error.code === 13)
  await assert.rejects(run(unknown), error => error.code === 13)
  assert.equal(await fs.readFile(path.join(unknown, 'random.txt'), 'utf8'), 'keep user file')
  assert.equal(await readAcl(unknown), unknownAcl)

  const broadKnown = path.join(root, 'broad-known-crabot')
  identity.createPrivateDirectory(broadKnown)
  await fs.writeFile(path.join(broadKnown, 'desktop-installation.json'), '{}')
  await fs.writeFile(path.join(broadKnown, 'keep.txt'), 'keep existing installation')
  await execute(icacls, [broadKnown, '/grant', '*S-1-5-11:(OI)(CI)(M)'], { timeout: 10000 })
  const authAcl = await readAcl(broadKnown)
  await assert.rejects(runCheck(broadKnown), error => error.code === 14 && /S-1-5-11/.test(error.stderr))
  await assert.rejects(run(broadKnown), error => error.code === 14 && /S-1-5-11/.test(error.stderr))
  assert.equal(await fs.readFile(path.join(broadKnown, 'keep.txt'), 'utf8'), 'keep existing installation')
  assert.equal(await readAcl(broadKnown), authAcl)

  await execute(icacls, [broadKnown, '/remove:g', '*S-1-5-11'], { timeout: 10000 })
  await execute(icacls, [broadKnown, '/grant', '*S-1-1-0:(W)'], { timeout: 10000 })
  const worldAcl = await readAcl(broadKnown)
  await assert.rejects(runCheck(broadKnown), error => error.code === 14 && /S-1-1-0/.test(error.stderr))
  await assert.rejects(run(broadKnown), error => error.code === 14 && /S-1-1-0/.test(error.stderr))
  assert.equal(await readAcl(broadKnown), worldAcl)

  const creatorOwnerKnown = path.join(root, 'creator-owner-known')
  identity.createPrivateDirectory(creatorOwnerKnown)
  await fs.writeFile(path.join(creatorOwnerKnown, 'desktop-installation.json'), '{}')
  await fs.writeFile(path.join(creatorOwnerKnown, 'keep.txt'), 'creator owner inherit only allowed')
  await execute(icacls, [creatorOwnerKnown, '/grant', '*S-1-3-0:(OI)(CI)(IO)(F)'], { timeout: 10000 })
  const coBefore = await fs.stat(creatorOwnerKnown, { bigint: true })
  await runCheck(creatorOwnerKnown)
  await run(creatorOwnerKnown)
  assert.equal((await fs.stat(creatorOwnerKnown, { bigint: true })).ino, coBefore.ino)
  assert.equal(await fs.readFile(path.join(creatorOwnerKnown, 'keep.txt'), 'utf8'), 'creator owner inherit only allowed')

  const junction = path.join(root, 'redirected'); await fs.symlink(selected, junction, 'junction')
  await assert.rejects(runCheck(junction), error => error.code === 12)
  await assert.rejects(run(junction), error => error.code === 12)
  const file = path.join(root, 'ordinary-file'); await fs.writeFile(file, 'never overwrite')
  await assert.rejects(runCheck(file), error => error.code === 12)
  await assert.rejects(run(file), error => error.code === 12)
  assert.equal(await fs.readFile(file, 'utf8'), 'never overwrite')
  await assert.rejects(runCheck(path.parse(root).root), error => error.code === 10)
  await assert.rejects(run(path.parse(root).root), error => error.code === 10)

  const program = path.join(selected, 'program/gui/Crabot.exe'), ready = path.join(root, 'loaded-program-ready')
  await fs.mkdir(path.dirname(program), { recursive: true }); await fs.copyFile(process.execPath, program)
  const child = spawn(program, ['-e', 'require("fs").writeFileSync(process.argv[1],"ready");setInterval(()=>{},1000)', ready], { stdio: 'ignore', windowsHide: true })
  const exited = once(child, 'exit')
  try {
    const limit = Date.now() + 15000
    while (!await fs.lstat(ready).catch(() => null)) {
      if (Date.now() > limit || child.exitCode !== null) throw new Error('Known program did not load')
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    await assert.rejects(execute(helper, [selected, '--check-programs'], { timeout: 10000 }), error => error.code === 2)
    child.kill(); await exited
    await execute(helper, [selected, '--check-programs'], { timeout: 10000 })
    assert.equal(await fs.readFile(path.join(selected, 'preserve.txt'), 'utf8'), 'existing installation and data stay')
  } finally { if (child.exitCode === null) { child.kill(); await exited } }
  console.log('CRABOT_INSTALL_DIRECTORY ' + JSON.stringify({ previous_plain_mkdir: previous, new_selected_private: true,
    selected_empty_private: true, absent_drive_root_child_created: true, missing_nested_parents_created: true,
    empty_broad_user_and_admin_recreated_private: true, administrators_owned_empty_accepted: true,
    nonempty_identity_and_contents_preserved: true, unknown_nonempty_rejected_code_13: true,
    broad_known_nonempty_rejected_code_14: true, creator_owner_inherit_only_accepted: true,
    running_installed_image_blocks_before_write: true, exited_image_passes_without_global_process_query: true,
    redirection_and_file_rejected_code_12: true, drive_root_rejected_code_10: true }))
} finally { await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) }
