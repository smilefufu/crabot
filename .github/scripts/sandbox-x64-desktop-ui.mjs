import { chromium } from './driver-source/package/index.mjs'
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
const results = { source: '3244d0a1ad8cabc6aa9e5e52c1d8fe418d06f8b2', seal: '3e8cfcc57ceb7d1e04824f31134ef1a30f75bcc025faed76b9429e6aca5058ea', observations: [] }
const execute = promisify(execFile)
function observe(facts) {
  results.observations.push(facts)
  console.log(JSON.stringify(facts))
}
const config = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const machine = config.machine
const shellQuote = value => "'"+value.split("'").join(String.fromCharCode(39,34,39,34,39))+"'"
const authority = `set -euo pipefail
test "$(cat /etc/machine-id)" = ${machine}
test "$(cat /opt/crabot/current-core)" = ${results.seal}
test "$(cat /proc/sys/kernel/random/boot_id)" = ${config.boot}
test "$(cat /var/lib/crabot-x64-qualification/.guest-authorization)" = "$(printf 'crabot-sandbox-qualification-phase1\\n%s' ${machine})"`
const cli = '/opt/crabot/bin/crabot'
function guestCommand(script) {
  return [...config.ssh.slice(1), ['/usr/bin/sudo','-n','/usr/bin/bash','-c',authority+'\n'+script].map(shellQuote).join(' ')]
}
function guest(script, timeout=15000) {
  return execFileSync('/usr/bin/ssh', guestCommand(script),
    { encoding:'utf8', stdio:['ignore','pipe','pipe'], timeout, maxBuffer:65536 }).trim()
}
const preflight = `/usr/bin/python3 -I -B - <<'PY'
import json,sqlite3
from pathlib import Path
registry=json.loads(Path('/etc/crabot/system/instances.json').read_text())['instances']
assert {row['user']:row['uid'] for row in registry}=={'cqp100-a':62178,'cqp100-b':62179}
with sqlite3.connect('file:/var/lib/crabot-execution/execution-state.sqlite?mode=ro',uri=True,timeout=4) as db:
    state=[(kind,json.loads(row)) for kind,row in db.execute('select kind,content from execution_records')]
    assert not any(kind=='commitment' or kind=='work_slot' and row['lease'] or kind=='domain' and row['state']!='stopped' for kind,row in state)
print(json.dumps({'port':3000+next(x for x in registry if x['uid']==62178)['port_offset'],
                  'cores':{row['uid']:row['phase'] for kind,row in state if kind=='core'}}))
PY`
const state = () => JSON.parse(guest(preflight))
async function batch(action) {
  const {stdout} = await execute('/usr/bin/ssh',
    guestCommand(cli+' system '+action+' --all'+(action==='stop'?' --yes':'')),
    {encoding:'utf8', timeout:230000, maxBuffer:65536})
  assert.match(stdout, /作业结束：2个实例/)
}
const initial = state()
assert.deepEqual(initial.cores,{62178:'running',62179:'running'})
observe({action:'reuse both actual Core generations from this formal x64 installation'})
const port = initial.port
assert(Number.isInteger(port) && port>=3100 && port<=12900)
const secret = guest(`/usr/bin/python3 -I -B - <<'PY'
from pathlib import Path
p=Path('/var/lib/crabot-x64-qualification/lab/cqp100-a/fixture-password-rotated')
assert p.resolve(strict=True)==p and p.is_file() and p.stat().st_uid==0
assert not p.stat().st_mode & 0o077 and 24<=p.stat().st_size<=128
print(p.read_text().strip())
PY`)
assert(/^[0-9a-f]{64}$/.test(secret))
const portSlot = net.createServer()
portSlot.listen(0, '127.0.0.1')
await once(portSlot,'listening')
const localPort = portSlot.address().port
await new Promise(resolve => portSlot.close(resolve))
const origin = 'http://127.0.0.1:'+localPort
const tunnelOptions = config.ssh.slice(1,-1)
const noForward = tunnelOptions.indexOf('ClearAllForwardings=yes')
assert(noForward > 0 && tunnelOptions[noForward-1] === '-o')
tunnelOptions.splice(noForward-1,2)
const tunnelArgs = [...tunnelOptions,'-o','ExitOnForwardFailure=yes','-o','ControlMaster=no',
   '-o','ControlPath=none','-o','ControlPersist=no','-N',
   '-L','127.0.0.1:'+localPort+':127.0.0.1:'+port,config.ssh.at(-1)]
const effective = execFileSync('/usr/bin/ssh',['-G',...tunnelArgs],{encoding:'utf8',maxBuffer:65536})
assert.match(effective,/^clearallforwardings no$/m)
assert.equal(effective.split(String.fromCharCode(10)).filter(line=>line.startsWith('localforward ')).length,1)
const tunnel = spawn('/usr/bin/ssh',tunnelArgs,
  {stdio:['ignore','ignore','ignore']})
const guestScript = `umask 077
printf '%s  %s\\n' 68c9f72b6b99cd488a80d503cfa195a244e88bb4666beaf14273c80dc1f5c090 /var/lib/crabot-x64-qualification/desktop-guest.py | /usr/bin/sha256sum -c -
exec /usr/bin/systemd-run --wait --pipe --collect --unit=cq-p125h47qnudws --property=Type=exec --property=RuntimeMaxSec=12min --property=CPUQuota=100% --property=MemoryMax=768M --property=MemorySwapMax=0 --property=TasksMax=96 /usr/bin/python3 -I -B /var/lib/crabot-x64-qualification/desktop-guest.py`

let workload, workloadFinished, log = ''
async function guestMarker(marker, timeout) {
  const end=Date.now()+timeout
  do {
    if(log.split('\n').includes(marker))return
    if(workload.exitCode!==null)throw new Error('Guest workload ended before '+marker)
    await delay(150)
  }while(Date.now()<end)
  throw new Error('Waiting for guest marker '+marker)
}
async function paintedColors(canvas) {
  return canvas.evaluate(el=>{
    if(!el.width||!el.height)return null
    const sample=document.createElement('canvas')
    sample.width=64
    sample.height=48
    const ctx=sample.getContext('2d',{willReadFrequently:true})
    if(!ctx)return null
    ctx.drawImage(el,0,0,sample.width,sample.height)
    const data=ctx.getImageData(0,0,sample.width,sample.height).data
    let green=0,blue=0,point=null
    const close=(i,r,g,b)=> Math.abs(data[i]-r)<18 && Math.abs(data[i+1]-g)<18 && Math.abs(data[i+2]-b)<18
    for(let y=2;y<sample.height-2;y++)for(let x=2;x<sample.width-2;x++){
       const i=4*(y*sample.width+x)
       if(close(i,21,200,136)){
         green++
         if(close(i+4,21,200,136)&&close(i+4*sample.width,21,200,136))
           point={x:(x+0.5)/sample.width,y:(y+0.5)/sample.height}
       }
       if(close(i,35,79,220))blue++
    }
    return green>60&&blue>60&&point ? {green,blue,point,width:el.width,height:el.height}:null
  })
}
let browser, stage='scoped instance start'
try {
  for(let i=0;i<35;i++){
    if(tunnel.exitCode!==null) throw new Error('test SSH tunnel stopped')
    try{const response=await fetch(origin+'/login',{ signal:AbortSignal.timeout(900) });if(response.ok)break}catch{}
    if(i===34)throw new Error('guest Admin not reachable')
    await delay(350)
  }
  stage='browser login'
  browser=await chromium.launch({executablePath:process.env.CRABOT_QA_CHROME,
      headless:true,chromiumSandbox:true,args:['--disable-background-networking','--disable-component-update']})
  results.browser=browser.version()
  const context=await browser.newContext({viewport:{width:1280,height:900}})
  await context.route('**/*',route=>{
    const url=new URL(route.request().url())
    return url.origin===origin||url.protocol==='data:'||url.protocol==='blob:'?route.continue():route.abort()
  })
  const page=await context.newPage()
  const settings=origin+'/settings#execution-protection'
  await page.goto(settings,{timeout:12000,waitUntil:'domcontentloaded'})
  await page.getByPlaceholder('请输入管理员密码').fill(secret)
  const loginResponse=page.waitForResponse(res=>new URL(res.url()).pathname==='/api/auth/login')
  await page.getByRole('button',{name:'进入系统'}).click()
  assert.equal((await loginResponse).status(),200)
  await page.goto(settings,{timeout:12000,waitUntil:'domcontentloaded'})
  stage='manually prepare own desktop'
  const panel=page.getByRole('region',{name:'执行保护'})
  await panel.getByText('基础执行保护已就绪',{exact:true}).waitFor({timeout:18000})
  await panel.getByRole('button',{name:'专属桌面',exact:true}).click()
  const desktop=panel.getByRole('region',{name:'专属桌面'})
  await desktop.getByRole('button',{name:'准备桌面'}).click()
  await desktop.getByText('等待下一次浏览器任务',{exact:true}).waitFor({timeout:8000})
  observe({action:'authenticated UI automation uses the prepare button',user_ready:true,pending_scope_only_own_instance:true})
  workload=spawn('/usr/bin/ssh',guestCommand(guestScript),{stdio:['pipe','pipe','pipe']})
  workloadFinished=new Promise(resolve=>workload.once('close',resolve))
  for(const stream of [workload.stdout,workload.stderr])stream.on('data',data=>{
     const text=data.toString().split(secret).join('[redacted]')
     log+=text
     if(log.length>200000){workload.stdin.end();return}
     process.stdout.write(text)
  })
  stage='headed browser and actual WebSocket GUI'
  await guestMarker('CQ_P125H47QNUDWS_REAL_BROWSER_VIEW_CAN_TEST',105000)
  await desktop.getByRole('button',{name:'查看桌面'}).click({timeout:10000})
  const window=page.getByRole('dialog',{name:'专属桌面'})
  await window.getByText('已连接专属桌面',{exact:true}).waitFor({timeout:18000})
  const canvas=window.locator('[aria-label="专属桌面画面"] canvas')
  await canvas.waitFor({state:'visible',timeout:7000})
  let pixel
  for(let i=0;i<24 && !pixel;i++){
    pixel=await paintedColors(canvas)
    if(!pixel)await delay(175)
  }
  assert(pixel,'Expected both exact colors from the site open in the confined browser')
  const rectangle=await canvas.boundingBox()
  assert(rectangle && rectangle.width>100 && rectangle.height>100)
  await page.mouse.move(rectangle.x+137*rectangle.width/pixel.width,rectangle.y+169*rectangle.height/pixel.height)
  await page.mouse.down()
  workload.stdin.write('POINTER_DOWN\n')
  try {
    await guestMarker('CQ_P125H47QNUDWS_REAL_BROWSER_X11_PRESS_CONFIRMED',11000)
  } finally {
    await page.mouse.up()
  }
  workload.stdin.write('POINTER_UP\n')
  await guestMarker('CQ_P125H47QNUDWS_REAL_BROWSER_X11_RELEASE_CONFIRMED',11000)
  observe({action:'real viewer drew the original page and X11 received button press and release',
    native_canvas:[pixel.width,pixel.height],known_site_colors_in_canvas:true,same_origin_noVNC:true,
    x11_button_press_and_release:true})
  stage='confirm persisted browser delivery with the viewer still active'
  workload.stdin.write('VIEWER_INTERACTING\n')
  for(let index=1;index<=8;index++){
    await page.mouse.move(rectangle.x+(137+index*20)*rectangle.width/pixel.width,
      rectangle.y+(169+index*15)*rectangle.height/pixel.height)
    await delay(120)
  }
  workload.stdin.write('VIEWER_MOVED\n')
  await guestMarker('CQ_P125H47QNUDWS_REAL_PAGE_CLICK_RECEIPT',12000)
  await guestMarker('CQ_P125H47QNUDWS_REAL_BROWSER_SHOULD_STOP_DESKTOP',105000)
  await window.getByRole('button',{name:'退出查看'}).click()
  await window.waitFor({state:'hidden'})
  stage='stop the original desktop in management UI'
  await desktop.getByRole('button',{name:'停止桌面',exact:true}).click()
  await page.getByRole('dialog',{name:'停止专属桌面？'}).getByRole('button',{name:'确认停止'}).click()
  await desktop.getByText('桌面尚未准备',{exact:true}).waitFor({timeout:85000})
  workload.stdin.write('UI_STOPPED\n')
  workload.stdin.end()
  await guestMarker('CQ_P125H47QNUDWS_LIVE_BROWSER_PROCESSES_AND_LEASE_RETURNED',65000)
  await guestMarker('CQ_P125H47QNUDWS_REAL_BROWSER_DESKTOP_WORKLOAD_PASSED',165000)
  assert.equal(await workloadFinished,0)
  observe({action:'normal browser stop followed by own Git',real_pointer_received:true,
    real_headed_scrapling_and_neighbor_git:true,work_domain_and_lease_released:true,same_work_slot_reused:true,original_live_chromium_tree_exited:true,original_user_new_git_worked:true})
  await batch('stop')
  assert.deepEqual(state().cores,{62178:'idle',62179:'idle'})
  results.verified_empty_ledger=true
  const receipt=log.match(/^CQ_P125H47QNUDWS_LIVE_STOP_TASK_DELIVERY_OBSERVATION (.+)$/m)
  assert(receipt)
  results.separate_delivery_observation=JSON.parse(receipt[1])
  const gitReceipt=log.match(/^CQ_P125H47QNUDWS_NEIGHBOR_DURABLE_GIT (.+)$/m)
  assert(gitReceipt)
  results.neighbor_durable_git=JSON.parse(gitReceipt[1])
  assert.equal(results.neighbor_durable_git.durable_admin_receipt,true)
  writeFileSync(config.result_file,JSON.stringify(results,null,2)+'\n',{flag:'wx'})
  console.log(JSON.stringify(results))
  if (results.separate_delivery_observation.delivery_confirmed !== true) {
    console.error('Missing durable delivery receipt during the successful live stop')
    process.exitCode=1
  }
} catch(error) {
  console.error('Qualification stage '+stage+': '+String(error.message).split(secret).join('[redacted]').slice(0,900))
  process.exitCode=1
  workload?.stdin.end()
  if (workloadFinished) await Promise.race([workloadFinished,delay(50000)])
  if (!workload || workload.exitCode!==null){
    try{await batch('stop')}catch{console.error('Test account stop needs verification')}
  }
} finally {
  await browser?.close().catch(()=>{})
  if(tunnel.exitCode===null)tunnel.kill()
}
