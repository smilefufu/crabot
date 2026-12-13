import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { assertExecutionRetirementHandoff } from '../system-execution-upgrade.mjs'

const root='/opt/crabot/releases/original',directory='/var/lib/crabot-execution/domain-gc'
const module=root+'/crabot-core/dist/execution-domain-metadata-owner.js'
function fixture(t,{supported=true,exists=true,files=[],fault=''}={}) {
  const missing=()=>{throw Object.assign(new Error('fixture missing'),{code:'ENOENT'})}
  t.mock.method(fs,'lstatSync',file=>{
    if(file===module&&!supported||file===directory&&!exists)return missing()
    const fileEntry=file===module,selected=file===directory
    return {uid:selected&&fault==='owner'?62001:0,mode:fileEntry?0o100644:selected?fault==='mode'?0o40755:0o40700:0o40755,
      isSymbolicLink:()=>selected&&fault==='link',isFile:()=>fileEntry||selected&&fault==='file',isDirectory:()=>!fileEntry&&!(selected&&fault==='file')}
  })
  const read=t.mock.method(fs,'readdirSync',file=>{assert.equal(file,directory);return files})
  return {read}
}
test('allows an old source without metadata support or any retirement directory',t=>{
  const f=fixture(t,{supported:false,exists:false})
  assert.doesNotThrow(()=>assertExecutionRetirementHandoff(root));assert.equal(f.read.mock.callCount(),0)
})
test('allows an empty protected directory after source Root consumed all originals',t=>{
  fixture(t);assert.doesNotThrow(()=>assertExecutionRetirementHandoff(root))
})
for(const options of [{exists:false},{files:['original.json']},{files:['.original.tmp']},{files:['unrecognized']},
  {supported:false,files:['original.json']},...['owner','mode','link','file'].map(fault=>({fault}))]) {
  test('refuses an unverified or nonempty handoff '+JSON.stringify(options),t=>{
    fixture(t,options)
    assert.throws(()=>assertExecutionRetirementHandoff(root),error=>error.code==='CRABOT_SYSTEM_PLATFORM_HANDOFF_UNVERIFIED'
      &&error.message.includes('不要手删状态'))
  })
}
