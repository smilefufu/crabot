import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

export const LINUX_EXECUTION_APPARMOR = 'crabot-sandbox-v1'
const assets = {
  'seccomp-base.json':'6416b47770785a41ac59073cdc77d9fe98517df2799dc83ef207e622de3053f6',
  'seccomp-work-arm64.json':'5697fef885a4c2b9614722ccf757d67ab9f2be7fd7219e0a0d5e0f01c2913677',
  'seccomp-work-amd64.json':'25177e883cf046a7ed1f46838c9c63c27e69d144b0ecda708a62a35855dae6c1',
  'apparmor.profile':'f845d721ea7bbc439fef868c9a27c918c0f682f5566cb18e4ebc624d015866c2',
} as const

/** Fixed release bytes, never a request/config-selected path or a cached allow result. */
function asset(name:keyof typeof assets):Buffer {
  const file=path.resolve(__dirname,'../vendor/opensandbox/security',name)
  if(fs.realpathSync(file)!==file)throw new Error('security asset path changed')
  for(let directory=path.dirname(file);;directory=path.dirname(directory)) {
    const info=fs.lstatSync(directory)
    if(!info.isDirectory()||info.uid!==0||(info.mode&0o022)!==0)throw new Error('security asset directory is not protected')
    if(path.dirname(directory)===directory)break
  }
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
  try {
    const info=fs.fstatSync(fd)
    if(!info.isFile()||info.uid!==0||(info.mode&0o022)!==0||info.nlink!==1||info.size>65536)throw new Error('security asset is not protected and bounded')
    const data=Buffer.alloc(65537);let size=0,count=0
    while(size<data.length&&(count=fs.readSync(fd,data,size,data.length-size,null))>0)size+=count
    if(size>65536)throw new Error('security asset exceeds bound')
    const bytes=data.subarray(0,size)
    if(createHash('sha256').update(bytes).digest('hex')!==assets[name])throw new Error('security asset digest changed')
    return bytes
  }finally{fs.closeSync(fd)}
}

export function verifyLinuxExecutionSecurity(role:'work'|'auxiliary',options:unknown):void {
  const arch=process.arch
  if(process.platform!=='linux'||!['arm64','x64'].includes(arch)||!['work','auxiliary'].includes(role))throw new Error('unqualified workload security platform or role')
  asset('apparmor.profile')
  const workProfile=arch==='x64'?'seccomp-work-amd64.json':'seccomp-work-arm64.json'
  const expected=JSON.parse(asset(role==='work'?workProfile:'seccomp-base.json').toString('utf8'))
  if(!Array.isArray(options)||options.length!==3||options.some(value=>typeof value!=='string')
    ||options.filter(value=>value==='no-new-privileges=true').length!==1
    ||options.filter(value=>value==='apparmor='+LINUX_EXECUTION_APPARMOR).length!==1)throw new Error('fixed workload security options differ')
  const seccomp=options.filter(value=>value.startsWith('seccomp='))
  if(seccomp.length!==1||!isDeepStrictEqual(JSON.parse(seccomp[0].slice(8)),expected))throw new Error('workload seccomp differs from fixed role')
}
