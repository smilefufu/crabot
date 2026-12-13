import test from 'node:test'
import assert from 'node:assert/strict'
import { captureLegacyConversionExit, requireLegacyConversionExit } from '../system-conversion-boot.mjs'

const oldBoot='60000000-0000-4000-8000-000000000001',newBoot='60000000-0000-4000-8000-000000000002'
const original={boot_id:oldBoot,machine_id:'a'.repeat(32)}
const plan={id:'60000000-0000-4000-8000-000000000003',install_root:'/opt/crabot candidate'}

test('records actual original boot and machine once, before any original shutdown',()=>{
  const progress={source_fence_id:'60000000-0000-4000-8000-000000000004'}
  assert.equal(captureLegacyConversionExit(progress,original),true)
  assert.deepEqual(progress,{source_fence_id:'60000000-0000-4000-8000-000000000004',legacy_exit_boot_id:oldBoot,legacy_exit_machine_id:original.machine_id})
  assert.equal(captureLegacyConversionExit(progress,{...original,boot_id:newBoot}),false)
  assert.equal(progress.legacy_exit_boot_id,oldBoot)
})

test('same boot explicitly requires administrator reboot without changing the original proof',()=>{
  const progress={};captureLegacyConversionExit(progress,original)
  const before=structuredClone(progress)
  assert.throws(()=>requireLegacyConversionExit(plan,progress,original),error=>{
    assert.equal(error.code,'CRABOT_SYSTEM_LEGACY_REBOOT_REQUIRED')
    assert.match(error.message,/管理员/);assert.ok(error.message.includes("'/opt/crabot candidate/bin/crabot' system recover "+plan.id+' --continue'))
    return true
  })
  assert.deepEqual(progress,before)
})

test('actual later boot on the same machine provides only old kernel exit, without any credit or domain edits',()=>{
  const progress={leases:['unknown'],commitments:['held']};captureLegacyConversionExit(progress,original)
  const before=structuredClone(progress)
  assert.doesNotThrow(()=>requireLegacyConversionExit(plan,progress,{...original,boot_id:newBoot}))
  assert.deepEqual(progress,before)
})

test('never imports another machine boot as proof or silently fills a malformed partial identity',()=>{
  for(const progress of [{legacy_exit_boot_id:oldBoot},{legacy_exit_machine_id:original.machine_id},
    {legacy_exit_boot_id:'fake',legacy_exit_machine_id:original.machine_id}]){
    const before=structuredClone(progress)
    assert.throws(()=>captureLegacyConversionExit(progress,original),{code:'CRABOT_SYSTEM_CONVERSION_UNVERIFIED'})
    assert.deepEqual(progress,before)
  }
  const progress={};captureLegacyConversionExit(progress,original)
  assert.throws(()=>requireLegacyConversionExit(plan,progress,{boot_id:newBoot,machine_id:'b'.repeat(32)}),{code:'CRABOT_SYSTEM_CONVERSION_UNVERIFIED'})
})

test('missing legacy job identity requires a newly captured boot, never an assumed past reboot',()=>{
  const progress={};const now={...original,boot_id:newBoot}
  assert.throws(()=>requireLegacyConversionExit(plan,progress,now),{code:'CRABOT_SYSTEM_CONVERSION_UNVERIFIED'})
  assert.equal(captureLegacyConversionExit(progress,now),true)
  assert.throws(()=>requireLegacyConversionExit(plan,progress,now),{code:'CRABOT_SYSTEM_LEGACY_REBOOT_REQUIRED'})
})

test('rejects malformed host facts before persisting any identity',()=>{
  for(const host of [{...original,boot_id:''},{...original,machine_id:'not-a-machine'},
    {...original,input:'untrusted'},null]){
    const progress={};assert.throws(()=>captureLegacyConversionExit(progress,host),{code:'CRABOT_SYSTEM_CONVERSION_UNVERIFIED'})
    assert.deepEqual(progress,{})
  }
})
