import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { writeCoreRelease } from '../core-release.mjs'
import materials from '../macos-vm-guest-materials.cjs'

const sha = value => createHash('sha256').update(value).digest('hex')
const cleanup = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close() })

function header({name = 'disk.raw', type = '0', size, binary = false}) {
  const h = Buffer.alloc(512)
  h.write(name, 0); h.write('0000600', 100); h.write('0000000', 108); h.write('0000000', 116)
  if (binary) { h[124] = 0x80; h.writeBigUInt64BE(BigInt(size), 128) }
  else h.write(size.toString(8).padStart(11, '0'), 124)
  h.write('00000000000', 136); h.fill(32, 148, 156); h.write(type, 156)
  h.write('ustar\0', 257); h.write('00', 263)
  h.write([...h].reduce((a,b)=>a+b,0).toString(8).padStart(6,'0')+'\0 ',148)
  return h
}
async function fixture(change = '') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-mac-guest-material-')))
  cleanup.push(()=>fs.rmSync(root,{recursive:true,force:true}))
  const core=path.join(root,'core'), dir=path.join(core,'crabot-native/build/Release')
  fs.mkdirSync(dir,{recursive:true,mode:0o700})
  const disk=Buffer.from('synthetic original disk\n')
  const h=header({name:change==='wrong-name'?'elsewhere':'disk.raw',type:change==='link'?'2':'0',
    size:change==='huge-header'?9*1024**3:disk.length,binary:['binary','huge-header'].includes(change)})
  const blocks=[h,disk,Buffer.alloc(512-disk.length)]
  if(change==='second') blocks.push(header({name:'extra',size:0}))
  blocks.push(Buffer.alloc(1024))
  const compressed=gzipSync(Buffer.concat(blocks))
  const kernel=Buffer.from('kernel'), initrd=Buffer.from('initrd')
  const descriptor={version:1,arch:process.arch,source_commit:'a'.repeat(40),guest_core_id:'b'.repeat(64),
    kernel_sha256:sha(kernel),initrd_sha256:sha(initrd),template_sha256:sha(compressed),disk:{bytes:disk.length,sha256:sha(disk)}}
  if(change==='arch') descriptor.arch=process.arch==='arm64'?'x64':'arm64'
  if(change==='source') descriptor.source_commit='f'.repeat(40)
  if(change==='compressed') descriptor.template_sha256='f'.repeat(64)
  if(change==='raw-digest') descriptor.disk.sha256='f'.repeat(64)
  for(const [name,data] of Object.entries({'guest-release.json':JSON.stringify(descriptor),'guest-kernel.bin':kernel,
    'guest-initrd.bin':initrd,'guest-seed.tar.gz':compressed})) fs.writeFileSync(path.join(dir,name),data,{mode:0o644})
  const index=await writeCoreRelease(core,{schema_version:1,version:'1.0.0',platform:'darwin',arch:process.arch,commit:'a'.repeat(40),source_dirty:false})
  const seal=JSON.parse(fs.readFileSync(path.join(core,'core-release.json'))).inventory_sha256
  assert.equal(index.files,4)
  const open=async()=>{const source=await materials.openMacUserVmGuestMaterials(core,seal);cleanup.push(()=>source.close());return source}
  const raw=fs.openSync(path.join(root,'scratch.raw'),'wx+',0o600);cleanup.push(()=>fs.closeSync(raw))
  return {core,dir,raw,disk,open}
}
for (const style of ['normal','binary']) test('expands only the one sealed regular file ('+style+')', async()=> {
  const f=await fixture(style), source=await f.open()
  assert.equal(source.disk.bytes,f.disk.length)
  await source.extractTo(f.raw)
  const read=Buffer.alloc(f.disk.length)
  assert.equal(fs.readSync(f.raw,read,0,read.length,0),read.length);assert.deepEqual(read,f.disk)
})
for (const mode of ['partial', 'complete', 'wrong-prefix', 'oversized']) test('preserves the registered disk on resume: '+mode, async () => {
  const f = await fixture(), source = await f.open()
  const initial = mode === 'partial' ? f.disk.subarray(0, 6) : mode === 'wrong-prefix' ? Buffer.from('OTHER')
    : mode === 'oversized' ? Buffer.concat([f.disk, Buffer.from('x')]) : f.disk
  fs.writeSync(f.raw, initial, 0, initial.length, 0)
  const id = fs.fstatSync(f.raw).ino
  const invalid = mode === 'wrong-prefix' || mode === 'oversized'
  if (invalid) await assert.rejects(source.extractTo(f.raw), {code: 'CRABOT_MAC_VM_INITIALIZATION'})
  else await source.extractTo(f.raw)
  const actual = Buffer.alloc(fs.fstatSync(f.raw).size)
  assert.equal(fs.readSync(f.raw, actual, 0, actual.length, 0), actual.length)
  assert.deepEqual(actual, invalid ? initial : f.disk)
  assert.equal(fs.fstatSync(f.raw).ino, id)
})
for(const issue of ['arch','source','compressed','raw-digest','link','second','wrong-name','huge-header','tampered','lost','alias','changed-after-open']) {
  test('rejects a guest material with '+issue,async()=>{
    const f=await fixture(issue), file=path.join(f.dir,'guest-kernel.bin')
    if(issue==='tampered') fs.writeFileSync(file,'kErNel')
    if(issue==='lost') fs.unlinkSync(file)
    if(issue==='alias') fs.linkSync(file,file+'.extra')
    await assert.rejects(async()=>{
      const source=await f.open()
      if(issue==='changed-after-open') {fs.renameSync(file,file+'.original');fs.writeFileSync(file,'kernel',{mode:0o644})}
      await source.extractTo(f.raw)
    },{code:'CRABOT_MAC_VM_INITIALIZATION'})
    assert(fs.fstatSync(f.raw).size<=f.disk.length)
  })
}
