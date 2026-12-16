'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const { prepareWindowsWorkOriginals, recoverWindowsWorkOriginals } = require('./windows-work-originals.cjs')

function requireOriginal(ok) {
  if (!ok) throw Error('无法核实 Windows 原安装的工作额度，请保留原目录并用原安装重试。')
}

function registration(selection, native) {
  selection.assertCurrent()
  const parent = path.join(selection.install_root, 'app')
  const ready = path.join(parent, 'work-quotas.json'), pending = path.join(parent, 'work-quotas.pending.json')
  function read(file) {
    let before
    try { before = fs.lstatSync(file, { bigint: true }) }
    catch (error) { if (error.code === 'ENOENT') return undefined; throw error }
    requireOriginal(before.isFile() && before.nlink === 1n && before.size > 0n && before.size <= 4096n && native.isOwnerOnlyFile(file) === true)
    const fd = fs.openSync(file, 'r')
    try {
      const opened = fs.fstatSync(fd, { bigint: true })
      requireOriginal(opened.isFile() && opened.nlink === 1n && opened.dev === before.dev && opened.ino === before.ino && opened.size === before.size)
      const bytes = Buffer.alloc(Number(before.size))
      requireOriginal(fs.readSync(fd, bytes, 0, bytes.length, 0) === bytes.length)
      const value = JSON.parse(bytes.toString())
      requireOriginal(value?.installation_id === selection.installation_id && value.owner === selection.owner
        && bytes.equals(Buffer.from(JSON.stringify(value) + '\n')))
      return value
    } finally { fs.closeSync(fd) }
  }
  return { ready, pending, read }
}

// The installer calls under its original lock. Only a newly claimed installation can start from nothing.
function prepareDesktopWorkAccount(selection, fresh, native = require('./process-identity.cjs')) {
  const { ready, pending, read } = registration(selection, native)
  const published = read(ready), interrupted = read(pending)
  if (published) {
    requireOriginal(!interrupted)
    return prepareWindowsWorkOriginals(selection, { state: 'verify', record: published }, native)
  }
  requireOriginal(interrupted || fresh === true)
  const original = prepareWindowsWorkOriginals(selection, interrupted ? { state: 'resume', record: interrupted } : {
    state: 'first',
    rememberOriginal(record) {
      selection.assertCurrent()
      native.writePrivateFile(pending, JSON.stringify(record) + '\n')
      return read(pending)
    }
  }, native)
  selection.assertCurrent()
  requireOriginal(isDeepStrictEqual(read(pending), original))
  native.renameFileNoReplace(pending, ready)
  requireOriginal(isDeepStrictEqual(read(ready), original))
  return original
}

async function recoverDesktopWorkAccount(selection, generation, native = require('./process-identity.cjs')) {
  const { ready, pending, read } = registration(selection, native)
  const record = read(ready)
  requireOriginal(record && !read(pending))
  return recoverWindowsWorkOriginals({
    ...selection,
    assertCurrent() {
      selection.assertCurrent()
      requireOriginal(isDeepStrictEqual(read(ready), record) && !read(pending))
    }
  }, record, generation, native)
}

module.exports = { prepareDesktopWorkAccount, recoverDesktopWorkAccount }
