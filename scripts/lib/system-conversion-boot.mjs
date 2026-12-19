// Old unprotected conversion only. A different boot proves old kernel exit,
// never current managed-domain retirement or returned resource credits.
import fs from 'node:fs'
import path from 'node:path'
import { readSystemBootId } from './system-context.mjs'
import { systemError } from './system-registry.mjs'
import { verifyRootDirectory } from './system-user.mjs'

const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)
const machine=value=>typeof value==='string'&&/^[a-f0-9]{32}$/.test(value)
const fail=()=>{throw systemError('旧无保护退出的开机或机器归属尚未核实，保留原作业和维护保护。','CRABOT_SYSTEM_CONVERSION_UNVERIFIED')}
function host(value){
  if(!value||Object.keys(value).length!==2||!uuid(value.boot_id)||!machine(value.machine_id))fail()
  return value
}
function original(progress){
  if(!uuid(progress.legacy_exit_boot_id)||!machine(progress.legacy_exit_machine_id))fail()
}
export function hasLegacyConversionExitRecord(progress){
  if(progress.legacy_exit_boot_id===undefined&&progress.legacy_exit_machine_id===undefined)return false
  original(progress);return true
}

/** Fixed Root-only reader, without caller-controlled file paths or environment. */
export function readLegacyConversionHost(){
  if(process.platform!=='linux'||process.getuid?.()!==0||process.geteuid?.()!==0)fail()
  verifyRootDirectory('/etc')
  const fd=fs.openSync('/etc/machine-id',fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW)
  try{
    const before=fs.fstatSync(fd)
    if(!before.isFile()||before.uid!==0||before.mode&0o022||before.nlink!==1||before.size<32||before.size>64)fail()
    const value=fs.readFileSync(fd,'utf8').trim(),after=fs.fstatSync(fd)
    if(before.dev!==after.dev||before.ino!==after.ino||before.size!==after.size||before.mtimeMs!==after.mtimeMs
      ||before.ctimeMs!==after.ctimeMs||before.uid!==after.uid||before.mode!==after.mode||before.nlink!==after.nlink)fail()
    return host({boot_id:readSystemBootId(),machine_id:value})
  }finally{fs.closeSync(fd)}
}

/** Root coordinator must persist both fields before sending original shutdown. */
export function captureLegacyConversionExit(progress,current){
  host(current)
  if(progress.legacy_exit_boot_id===undefined&&progress.legacy_exit_machine_id===undefined){
    progress.legacy_exit_boot_id=current.boot_id;progress.legacy_exit_machine_id=current.machine_id
    return true
  }
  original(progress)
  if(progress.legacy_exit_machine_id!==current.machine_id)fail()
  return false
}

export function requireLegacyConversionExit(plan,progress,current){
  host(current);original(progress)
  if(progress.legacy_exit_machine_id!==current.machine_id)fail()
  if(progress.legacy_exit_boot_id===current.boot_id){
    const command="'"+path.posix.join(plan.install_root,'bin/crabot').replaceAll("'","'\\''")+"'"
    throw systemError('旧无保护执行仍属于本次开机，尚未确认整树退出。请管理员保存其它业务工作后重启服务器，再执行 sudo '+command
      +' system recover '+plan.id+' --continue；仅在原作业完成目标保护核验后恢复原运行的内置实例。Crabot 不自动重启或重做旧任务。',
    'CRABOT_SYSTEM_LEGACY_REBOOT_REQUIRED')
  }
}
