// Build-time fixed asset cache only; never selected by an installed MCP or Root request.
import { promises as fs, createReadStream } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

export async function prepareCachedScraplingPython(root, directory, version, cache, run) {
  const pins = JSON.parse(await fs.readFile(join(root, 'scripts/scrapling/python-archives.json'), 'utf8'))
  const asset = pins[process.platform + '-' + process.arch]
  if (!asset || asset.version !== version || !/^[A-Za-z0-9+_.-]+\.tar\.gz$/.test(asset.name)
    || !/^cpython-[0-9]+\.[0-9]+\.[0-9]+-[a-z0-9_-]+$/.test(asset.key) || !/^[a-f0-9]{64}$/.test(asset.sha256)) {
    throw new Error('Pinned Python cache asset is unavailable for this build target/version')
  }
  const archive = join(cache, asset.name), info = await fs.lstat(archive), sha = createHash('sha256')
  if (!info.isFile() || info.size < 1 || info.size > 128 * 1024 * 1024) throw new Error('Pinned Python cache asset must be a bounded ordinary file')
  for await (const chunk of createReadStream(archive)) sha.update(chunk)
  if (sha.digest('hex') !== asset.sha256) throw new Error('Pinned Python cache asset SHA-256 mismatch')
  const target = join(directory, asset.key)
  await fs.mkdir(directory, { recursive: true })
  await fs.mkdir(target)
  await run(process.platform === 'win32' ? join(process.env.SystemRoot, 'System32/tar.exe') : 'tar',
    ['-xf', archive, '-C', target, '--strip-components=1'])
}
