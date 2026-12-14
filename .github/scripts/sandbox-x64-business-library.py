#!/usr/bin/python3
"""Shared local fixture functions for the two-UID C4 system qualification."""
import hashlib
import json
import os
import pwd
import re
import sqlite3
import subprocess
import time
from pathlib import Path

ROOT = Path('/var/lib/crabot-qualification')
LAB = ROOT/'managed-p116-fresh'
INSTALL = Path('/opt/crabot')
RELEASE_ID = 'aaf4c29fd635444008f437a5b98bf7b9389a09b00ca34a1f4a1d1ca04a7883b7'
RELEASE = INSTALL/'releases'/RELEASE_ID
CLI = str(INSTALL/'bin/crabot')
REGISTRY = Path('/etc/crabot/system/instances.json')
DB = Path('/var/lib/crabot-execution/execution-state.sqlite')
ACCOUNTS = {'cqp100-a':62178, 'cqp100-b':62179}
DOCKER = [str(RELEASE/'.execution-runtime/bin/docker'), '--host', 'unix:///run/crabot-execution-engine/engine.sock']

def guard():
    os.umask(0o077)
    assert os.geteuid()==0
    assert Path('/etc/machine-id').read_text().strip()==CASE['machine_id']
    assert (INSTALL/'current-core').read_text().strip()==RELEASE_ID
    assert (LAB/'new-platform-ready').is_file()

def registry():
    return json.loads(REGISTRY.read_text())['instances']

def rows():
    with sqlite3.connect(f'file:{DB}?mode=ro', uri=True, timeout=5) as conn:
        return [(k,json.loads(v)) for (k,v) in conn.execute('select kind,content from execution_records')]

def digest(p):
    with Path(p).open('rb') as f:
        return hashlib.file_digest(f,'sha256').hexdigest()

def write_json(file, value):
    with file.open('x') as f: json.dump(value, f, ensure_ascii=False, indent=2)
    if file.parent==Path('/tmp'): file.chmod(0o644)

def record(name,value):
    write_json(LAB/(name+'.json'),value)
    write_json(Path('/tmp/cq-p110-'+name+'-20261203.json'),value)
    print(json.dumps(value,ensure_ascii=False),flush=True)

def capture(command, logfile, timeout=80):
    begin=time.monotonic()
    with (LAB/logfile).open('xb') as out:
        p=subprocess.run(command,stdout=out,stderr=subprocess.STDOUT,timeout=timeout)
    return p.returncode,round(time.monotonic()-begin,3)

def as_owner(account):
    assert account in ACCOUNTS and pwd.getpwnam(account).pw_uid==ACCOUNTS[account]
    return ['/usr/bin/sudo','-n','-H','-u',account,'--',CLI]

def registered_pair():
    actual={r['user']:r for r in registry()}
    assert {s:x['uid'] for s,x in actual.items() if x['enabled']}==ACCOUNTS
    assert {n: bool(r['autostart']) for n,r in actual.items()}=={n:n.endswith('-a') for n in ACCOUNTS}
    return actual

def current_cores(state):
    return {c['uid']:c for k,c in state if k=='core'}

def batch(action,tag,timeout=210):
    registered_pair()
    command=[CLI,'system',action,'--all']
    if action in ('stop','restart'): command+=['--yes']
    logfile=tag+'.log'
    rc,secs=capture(command,logfile,timeout)
    match=re.search(r'已提交作业 ([a-f0-9-]{36})', (LAB/logfile).read_text())
    result={'command':' '.join(command[1:]),'exit_code':rc,'seconds':secs,'job_submitted':bool(match),
            'phase':None,'results':[]}
    if match:
        private=REGISTRY.parent/'jobs'/(match[1]+'.json')
        job=json.loads(private.read_text())
        assert job['plan']['action']==action
        assert {r['entry']['uid'] for r in job['plan']['items']}==set(ACCOUNTS.values())
        progress=job['progress'] or {}
        result.update(job_id=match[1],phase=job['phase'], results=[
            {k:row[k] for k in ('uid','user','state','code','observed_state') if k in row}
            for row in progress.get('results',[])])
    return result

def used(state,kind):
    dims=('memory_bytes','pids')
    return {d:sum(v['resources'][d] for k,v in state if k==kind) for d in dims}

def profile():
    return json.loads((RELEASE/'execution-profile.json').read_text())

def domains_active(state):
    return [v for k,v in state if k=='domain' and v['state']!='stopped']

def core_limits(core):
    birth=core['birth']
    assert core['phase']=='running' and birth['controller']['owner']==str(core['uid'])
    base=Path('/sys/fs/cgroup')/birth['cgroup_path'].lstrip('/')
    assert base.is_dir()
    found={k:(base/k).read_text().strip() for k in ('memory.max','memory.swap.max','cpu.max','pids.max')}
    expect=birth['limits']
    period=int(found['cpu.max'].split()[1])
    assert found['memory.max']==str(expect['memory_bytes']) and found['pids.max']==str(expect['pids'])
    assert found['memory.swap.max']=='0' and int(found['cpu.max'].split()[0])*10**9==expect['nano_cpus']*period
    return {'uid':core['uid'],'current_uid_verified':True,'limits':found}

def inventory():
    return subprocess.check_output(DOCKER+['ps','--all','--format','{{.Names}}'],text=True,timeout=7).splitlines()

def only_scoped_instances(state):
    assert set(current_cores(state))==set(ACCOUNTS.values())
    assert sum(k=='pool_baseline' for k,_ in state)==7
    assert sum(k=='pool_slot' and v['baseline']['kind']=='control' for k,v in state)==3 and sum(k=='pool_slot' and v['baseline']['kind']=='work' for k,v in state)==4

#!/usr/bin/python3
"""Enroll two entirely new local fixtures through the released administrator CLI and run --all."""
import errno
import json
import os
import pty
import pwd
import secrets
import select
import subprocess
import time

def enroll(account, uid):
    data=LAB/account
    data.mkdir(mode=0o700)
    try: pwd.getpwuid(uid)
    except KeyError: pass
    else: raise RuntimeError('Test UID must be new')
    assert not Path('/home',account).exists() and not any(r['user']==account for r in registry())
    subprocess.run(['/usr/sbin/useradd','--uid',str(uid),'--user-group','--create-home','--shell','/bin/bash',account],
                   check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=20)
    password=secrets.token_urlsafe(30).encode()
    with (data/'fresh-fixture-password').open('xb') as f:f.write(password+b'\n')
    master,slave=pty.openpty()
    started=time.monotonic()
    p=subprocess.Popen([CLI,'system','user','add',account,'--autostart' if account.endswith('-a') else '--no-autostart'],stdin=slave,stdout=slave,stderr=slave,close_fds=True)
    os.close(slave)
    raw=bytearray()
    prompts=('浏览器初始密码（输入不回显）：'.encode(),'再次输入：'.encode())
    next_prompt=0
    try:
        until=started+150
        while time.monotonic()<until:
            if select.select([master],[],[],.3)[0]:
                try: chunk=os.read(master,8192)
                except OSError as error:
                    if error.errno==errno.EIO: break
                    raise
                if not chunk:break
                raw.extend(chunk)
                assert len(raw)<32768
                if next_prompt<len(prompts) and prompts[next_prompt] in raw:
                    os.write(master,password+b'\r');next_prompt+=1
            elif p.poll() is not None:break
        code=p.wait(timeout=3)
    finally:
        os.close(master)
        (data/'enroll.log').write_bytes(bytes(raw).replace(password,b'[redacted]'))
    assert next_prompt==2 and code==0
    print(f'Official registration for fixture UID {uid} completed in {time.monotonic()-started:.2f}s',flush=True)

#!/usr/bin/python3
"""Real two-instance tasks plus an admission refusal and cross-instance budget reuse."""
import concurrent.futures
import http.server
import json
import os
import subprocess
import threading
import time
import urllib.error
import urllib.request
import uuid

A,B=tuple(ACCOUNTS)
MODEL='cq-local-deterministic-model'

def wait_for(read, why, seconds=50, interval=.2):
    until=time.monotonic()+seconds
    while time.monotonic()<until:
        result=read()
        if result:return result
        time.sleep(interval)
    raise RuntimeError('Timed out: '+why)

def object_with(text,field):
    if not isinstance(text,str):return {}
    decoder=json.JSONDecoder()
    for i,c in enumerate(text):
        if c!='{':continue
        try:value,_=decoder.raw_decode(text,i)
        except ValueError:continue
        if isinstance(value,dict) and field in value:return value
    return {}

class Fixture:
    def __init__(self,account):
        self.name=account
        self.entry=registered_pair()[account]
        self.uid=self.entry['uid']
        self.owner_id=hashlib.sha256(f"{self.uid}\0{self.entry['data_dir']}".encode()).hexdigest()
        self.data=Path(self.entry['data_dir'])
        self.work=self.data/'workspaces/default'
        assert self.work.is_dir() and self.work.stat().st_uid==self.uid
        self.branch='cq-batch-a' if account==A else 'cq-batch-b'
        if not (self.work/'.git').is_dir():
            subprocess.run(['/usr/bin/sudo','-n','-H','-u',account,'--','/usr/bin/git','-C',str(self.work),'init','--quiet','-b',self.branch],
                           check=True,timeout=8)
        self.api_port=3000+self.entry['port_offset']
        self.auth='cq-batch-'+account
        self.token=None
        self.job=None
        self.unqualified_requests=0
        self.opener=urllib.request.build_opener(urllib.request.ProxyHandler({}))
        owner=self
        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self,*_):
                return
            def do_POST(self):
                if self.path == "/unqualified-mcp":
                    owner.unqualified_requests += 1
                    self.send_error(405)
                    return
                if self.path!='/v1/chat/completions' or self.headers.get('Authorization')!='Bearer '+owner.auth:
                    self.send_error(403);return
                n=int(self.headers.get('Content-Length','-1'))
                if not 0<n<=4*1024**2:
                    self.send_error(400);return
                request=json.loads(self.rfile.read(n))
                if request.get('stream'):
                    try:data=owner.reply(request)
                    except threading.BrokenBarrierError:
                        self.send_error(503);return
                    output=b''.join(('data: '+json.dumps(row)+'\n\n').encode() for row in data)+b'data: [DONE]\n\n'
                    mime='text/event-stream'
                else:
                    output=json.dumps({'id':'cq-title','object':'chat.completion','created':int(time.time()),'model':MODEL,
                         'choices':[{'index':0,'message':{'role':'assistant','content':('{"verdict":"allow","issues":[]}' if 'verdict' in json.dumps(request.get('messages',[]), ensure_ascii=False) and 'issues' in json.dumps(request.get('messages',[]), ensure_ascii=False) else '双实例受管验收')},'finish_reason':'stop'}]}).encode()
                    mime='application/json'
                self.send_response(200)
                self.send_header('Content-Type',mime)
                self.send_header('Content-Length',str(len(output)))
                self.end_headers()
                self.wfile.write(output)
            def do_GET(self):
                if self.path == "/unqualified-mcp":
                    owner.unqualified_requests += 1
                    self.send_error(405)
                    return
                if self.path!='/v1/models':
                    self.send_error(404);return
                out=json.dumps({'object':'list','data':[{'id':MODEL,'object':'model'}]}).encode()
                self.send_response(200)
                self.send_header('Content-Type','application/json')
                self.send_header('Content-Length',str(len(out)))
                self.end_headers()
                self.wfile.write(out)
        port_file=LAB/self.name/'fixture-provider-port'
        port=int(port_file.read_text()) if port_file.exists() else 0
        assert port==0 or 1024<=port<=65535
        self.server=http.server.ThreadingHTTPServer(('127.0.0.1',port),Handler)
        if port==0:
            with port_file.open('x') as stream: stream.write(str(self.server.server_port))
        threading.Thread(target=self.server.serve_forever,daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()

    def api(self,method,path,body=None,mime='application/json'):
        headers={'Content-Type':mime}
        if self.token:headers['Authorization']='Bearer '+self.token
        if isinstance(body,dict):body=json.dumps(body).encode()
        request=urllib.request.Request(f'http://127.0.0.1:{self.api_port}/api'+path,method=method,data=body,headers=headers)
        try:
            with self.opener.open(request,timeout=75 if path.endswith('/restart') else 18) as response:
                raw=response.read(1024**2)
                return json.loads(raw) if raw else None
        except urllib.error.HTTPError as error:
            raise RuntimeError(f'{self.name} {method} {path} HTTP {error.code}') from None

    def configure(self, enable):
        old=(LAB/self.name/'fresh-fixture-password').read_text().strip()
        new=uuid.uuid4().hex+uuid.uuid4().hex
        self.token=self.api('POST','/auth/login',{'password':old})['token']
        self.api('POST','/auth/change-password',{'old_password':old,'new_password':new})
        (LAB/self.name/'fixture-password-rotated').write_text(new+'\n')
        self.token=self.api('POST','/auth/login',{'password':new})['token']
        configured=self.api('GET','/mcp-servers')
        git,=[x for x in configured if x['name']=='git']
        self.git_id=git['id']
        self.default_kept = sorted(item['name'] for item in configured if item.get('enabled') and item.get('is_builtin'))
        assert {'computer-use','lsp','scrapling','git'} <= set(self.default_kept)
        provider=self.api('POST','/model-providers',{'type':'manual','name':'隔离验收模型','format':'openai',
            'endpoint':f'http://127.0.0.1:{self.server.server_port}/v1','api_key':self.auth,
            'models':[{'model_id':MODEL,'name':MODEL}]})
        self.api('PATCH','/model-config/global',{'default_llm_provider_id':provider['id'],'default_llm_model_id':MODEL})
        self.ready()

    def ready(self):
        def read():
            try:
                self.api('GET','/chat/messages?limit=1')
                return True
            except RuntimeError as error:
                if 'HTTP 503' not in str(error):raise
                return False
        wait_for(read,'authenticated Admin chat ready for '+self.name,45)

    def set_git(self,on):
        return self.api('PATCH','/mcp-servers/'+self.git_id,{'enabled':on})

    def log_tail(self,offset):
        return (self.data/'logs/crabot-agent.log').read_bytes()[offset:]

    def log_offset(self):
        return (self.data/'logs/crabot-agent.log').stat().st_size

    def reply(self, request):
        if self.job and self.job.get('git_logs'):
            return reply_git_logs(self, request)
        task=self.job
        messages=request.get('messages',[])
        names={row.get('function',{}).get('name') for row in request.get('tools',[])}
        history={row.get('tool_call_id'):row.get('content','') for row in messages if row.get('role')=='tool'}
        chosen=None
        if task and task['marker'] in json.dumps(messages,ensure_ascii=False):
            call,sent,catalog=(task['id']+'_'+tag for tag in ('git','sent','catalog'))
            actual=object_with(history.get(call),'branch')
            if task['git'] and actual:
                files={row.get('path') for row in actual.get('changes',[])}
                if actual['branch']==self.branch and task['marker'] in files and not any(
                    p and p.startswith('cq-batch-'+('b-' if self.name==A else 'a-')) for p in files
                ):
                    task['git_verified']=True
            if object_with(history.get(sent),'platform_message_id').get('platform_message_id'):
                task['delivered']=True
                task['end_mono_ms']=int(time.monotonic()*1000)
            elif (not task['git'] or task['git_verified']) and 'send_message' in names:
                chosen=(sent,'send_message',{'channel_id':'admin-web','session_id':task.get('session','admin-chat'),
                     'content':'已完成本次隔离验收 '+task['marker'],'content_type':'text','post_send_action':'none'})
            elif task['git'] and call not in history:
                if 'mcp__git__git_status' in names:
                    chosen=(call,'mcp__git__git_status',{'cwd':'/workspace'})
                elif catalog not in history and 'load_tool_family' in names:
                    chosen=(catalog,'load_tool_family',{'family':'mcp__git'})
            if chosen and chosen[1] in ('mcp__git__git_status','send_message') and task.get('gate') and not task['entered']:
                task['entered']=True
                task['enter_mono_ms']=int(time.monotonic()*1000)
                task['gate'].wait(timeout=18)
        delta={'role':'assistant','content':'验收结束。' if task and task['delivered'] else ''}
        finish='stop'
        if chosen:
            delta={'role':'assistant','tool_calls':[{'index':0,'id':chosen[0],'type':'function',
                                'function':{'name':chosen[1],'arguments':json.dumps(chosen[2],ensure_ascii=False)}}]}
            finish='tool_calls'
        common={'id':'chatcmpl-cq-'+uuid.uuid4().hex,'object':'chat.completion.chunk','created':int(time.time()),'model':MODEL}
        return [{**common,'choices':[{'index':0,'delta':content,'finish_reason':end}]}
                for content,end in ((delta,None),({},finish))]

    def request(self,tag,git,gate=None,git_logs=None):
        marker=f'cq-batch-{self.name[-1]}-{tag}.txt'
        task={'marker':marker,'id':'cq_'+self.name[-1]+'_'+uuid.uuid4().hex[:12],
              'git':git,'git_verified':False,'delivered':False,'entered':False,'gate':gate,'git_logs':git_logs,
              'expect_unknown':tag=='observe-mcp-timeout'}
        self.job=task
        if git:
            assert not (self.work/marker).exists()
            subprocess.run(['/usr/bin/sudo','-n','-H','-u',self.name,'--','/usr/bin/tee',str(self.work/marker)],
                input=b'synthetic git workspace marker\n',stdout=subprocess.DEVNULL,check=True,timeout=8)
            message=(f'使用同一 Git MCP 连接读取指定测试仓库的提交记录，再回复请求标记 {marker}。' if git_logs
                     else f'用真实 Git MCP 的 git_status 检查本人工作区的 {marker}，然后回复。只读操作。')
        else:
            message=f'用 send_message 回复测试标记 {marker}。这是本次普通对话验收。'
        boundary='cq-multipart-'+uuid.uuid4().hex
        values=[('request_id',str(uuid.uuid4())),('text',message)]
        body=''.join(f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'
                     for key,value in values)+f'--{boundary}--\r\n'
        task['request_mono_ms']=int(time.monotonic()*1000)
        self.api('POST','/chat/messages',body.encode(),'multipart/form-data; boundary='+boundary)
        wait_for(lambda:task['delivered'] and (not git or task['git_verified']),
                 tag+' actual tool receipt',168 if task['expect_unknown'] else (92 if tag=='protected-chromium-real-page' else 58))
        return {k:v for k,v in task.items() if k not in ('gate','id')}

def exact_domain(state,owner):
    found=[v for v in domains_active(state) if v['owner']['instance_id']==owner and v['state']=='ready' and not v['stop_requested']]
    return found[0] if len(found)==1 else None

def work_proof(state, fixture):
    domain=exact_domain(state,fixture.owner_id)
    assert domain is not None
    commitment,=[v for k,v in state if k=='commitment' and v['commitment_id']==domain['commitment_id']]
    slot,=[v for k,v in state if k=='work_slot' and v['lease'] and v['lease']['domain_id']==domain['domain_id']]
    names={'sandbox-'+domain['sandbox_id'], 'sandbox-egress-'+domain['sandbox_id']}
    assert names <= set(inventory())
    children=[]
    for name in sorted(names):
        pid=int(subprocess.check_output(DOCKER+['inspect','--format','{{.State.Pid}}',name],text=True,timeout=6))
        line=Path('/proc',str(pid),'cgroup').read_text().strip()
        assert line.startswith('0::'+slot['parent']['cgroup_path']+'/')
        base=Path('/sys/fs/cgroup')/line[3:].lstrip('/')
        limits={k:(base/k).read_text().strip() for k in ('memory.max','memory.swap.max','cpu.max','pids.max')}
        assert limits['memory.swap.max']=='0'
        children.append((pid,base,limits))
    return (domain,commitment,slot,children)

def was_released(previous,now,replacement):
    domain,commitment,slot,children=previous
    assert not any(k=='commitment' and v['commitment_id']==commitment['commitment_id'] for k,v in now)
    remaining=[v for k,v in now if k=='domain' and v['domain_id']==domain['domain_id']]
    assert all(v['state']=='stopped' for v in remaining)
    if not remaining:
        assert all(not (STATE/'plans'/(prefix+domain['domain_id']+'.json')).exists() for prefix in ['domain-','creation-','create-receipt-','deletion-source-'])
        assert not (STATE/'domain-gc'/(domain['domain_id']+'.json')).exists()
    new_slot,=[v for k,v in now if k=='work_slot' and v['baseline_id']==slot['baseline_id']]
    assert new_slot['parent']==slot['parent']
    assert not any(k=='work_slot' and (v.get('lease') or {}).get('lease_id')==slot['lease']['lease_id'] for k,v in now)
    if new_slot['lease'] is not None:
        assert new_slot==replacement[2] and new_slot['lease']['domain_id']==replacement[0]['domain_id']
        assert new_slot['lease']['lease_id']!=slot['lease']['lease_id']
    print('CQ_P102_ORIGINAL_SETTLED',json.dumps({'original_commitment_released':True,
          'original_lease_released':True,'same_slot_reused':new_slot['lease'] is not None,
          'replacement_same_resources':replacement is not None and replacement[1]['resources']==commitment['resources']}),flush=True)
    assert all(not Path('/proc',str(p)).exists() and not group.exists() for p,group,_ in children)



SOURCE = '6116a1ce50e891fbdb72b58878602cfe41c9469f'
HTTP_FIXTURE = 'p62-unqualified-local-http-final'


def git_connected(fixture, offset):
    return b'Connected to "git" (stdio)' in fixture.log_tail(offset)


def same_work(first, current):
    domain_keys = ('domain_id', 'sandbox_id', 'commitment_id', 'owner', 'execution_id', 'state', 'stop_requested')
    assert all(first[0][key] == current[0][key] for key in domain_keys)
    assert first[1] == current[1]
    assert first[2]['lease']['lease_id'] == current[2]['lease']['lease_id']
    assert first[2]['identity'] == current[2]['identity']
    assert first[3] == current[3]


import stat

def reply_git_logs(fixture, request):
    task=fixture.job
    messages=request.get('messages',[])
    names={row.get('function',{}).get('name') for row in request.get('tools',[])}
    history={row.get('tool_call_id'):row.get('content','') for row in messages if row.get('role')=='tool'}
    call_ids=[task['id']+'-log-'+str(i) for i in range(len(task['git_logs']))]
    sent=task['id']+'-delivered'
    catalog=task['id']+'-catalog'
    selected=[]
    if task['marker'] in json.dumps(messages,ensure_ascii=False):
        matched=[expected in object_with(history.get(call_id),'log').get('log','')
                 for call_id,(_,expected) in zip(call_ids,task['git_logs'])]
        task['unknown_verified']=len(call_ids)==1 and 'MCP_CALL_OUTCOME_UNKNOWN' in str(history.get(call_ids[0],''))
        if len(call_ids)==1 and 'MCP_CLEANUP_OUTCOME_UNKNOWN' in str(history.get(call_ids[0],'')):
            task['cleanup_unknown_observed']=True
        task['git_verified']=task['unknown_verified'] if task['expect_unknown'] else all(matched)
        task['matching_logs']=sum(matched)
        if object_with(history.get(sent),'platform_message_id').get('platform_message_id'):
            task['delivered']=True
        elif task['git_verified'] and 'send_message' in names:
            selected=[(sent,'send_message',{'channel_id':'admin-web','session_id':'admin-chat',
              'content':'本地提交记录已核对 '+task['marker'],'content_type':'text','post_send_action':'none'})]
        elif 'mcp__git__git_log' in names and not task.get('parallel_sent'):
            task['parallel_sent']=True
            selected=[(call_id,'mcp__git__git_log',{'cwd':'/workspace/'+work,'count':1})
                       for call_id,(work,_) in zip(call_ids,task['git_logs'])]
        elif catalog not in history and 'load_tool_family' in names and not task.get('parallel_sent'):
            selected=[(catalog,'load_tool_family',{'family':'mcp__git'})]
    delta={'role':'assistant','content':'验收结束。' if task['delivered'] else ''}
    finish='stop'
    if selected:
        delta['tool_calls']=[{'index':i,'id':call_id,'type':'function',
            'function':{'name':name,'arguments':json.dumps(args,ensure_ascii=False)}}
            for i,(call_id,name,args) in enumerate(selected)]
        finish='tool_calls'
    common={'id':'chatcmpl-cq-'+uuid.uuid4().hex,'object':'chat.completion.chunk','created':int(time.time()),'model':MODEL}
    return [{**common,'choices':[{'index':0,'delta':content,'finish_reason':end}]}
            for content,end in ((delta,None),({},finish))]


class GitReadGate:
    """A fixture-owned FIFO provides timing evidence from actual Git, with bounded release."""
    def __init__(self, fixture, number):
        self.repo='p62-real-log-'+str(number)
        self.commit='local qualification log '+str(number)
        directory=fixture.work/self.repo
        sudo=['/usr/bin/sudo','-n','-H','-u',fixture.name,'--']
        def owner(*command):
            subprocess.run(sudo+list(map(str,command)),stdout=subprocess.DEVNULL,check=True,timeout=5)
        owner('/usr/bin/mkdir','-m','700',directory)
        git=('/usr/bin/git','-C',directory)
        owner(*git,'init','--quiet')
        owner(*git,'-c','user.name=Qualification','-c','user.email=qualifier@example.invalid','commit','--allow-empty','-qm',self.commit)
        owner(*git,'config','--local','--add','include.path','qualification-read-gate')
        self.pipe=directory/'.git/qualification-read-gate'
        self.ready=directory/'.git/qualification-read-gate-ready'
        owner('/usr/bin/mkfifo','-m','600',self.pipe)
        owner('/usr/bin/touch',self.ready)
        assert self.pipe.lstat().st_uid==fixture.uid and stat.S_ISFIFO(self.pipe.lstat().st_mode)
        assert self.ready.lstat().st_uid==fixture.uid and stat.S_ISREG(self.ready.lstat().st_mode)
        self.uid=fixture.uid
        self.fd=None
        self.released=False

    def arrived(self):
        if self.released or self.fd is not None:
            return True
        try:self.fd=os.open(self.pipe,os.O_WRONLY|os.O_NONBLOCK|os.O_NOFOLLOW)
        except OSError as error:
            if error.errno!=errno.ENXIO:raise
        return self.fd is not None

    def release(self):
        if self.released:return
        self.arrived()
        assert self.pipe.lstat().st_uid==self.uid and stat.S_ISFIFO(self.pipe.lstat().st_mode)
        os.replace(self.ready,self.pipe)
        self.released=True
        if self.fd is not None:
            fd,self.fd=self.fd,None
            try:os.write(fd,b'\n')
            except OSError as error:
                if error.errno!=errno.EPIPE:raise
            finally:os.close(fd)


def read_git_processes(proof):
    found=set()
    for _,group,_ in proof[3]:
        for proc_file in [group/'cgroup.procs',*group.rglob('cgroup.procs')]:
            for pid in proc_file.read_text().split():
                try:data=Path('/proc',pid,'cmdline').read_bytes().split(b'\0')
                except FileNotFoundError:continue
                if len(data)>2 and Path(os.fsdecode(data[0])).name=='git' and data[1]==b'log':
                    found.add(int(pid))
    return sorted(found)



class CatalogueProbe:
    probing = False

    def reply(self, request):
        if not self.probing or not self.job:
            return super().reply(request)
        task = self.job
        messages = request.get('messages', [])
        names = {row.get('function', {}).get('name') for row in request.get('tools', [])}
        history = {row.get('tool_call_id'): row.get('content', '') for row in messages if row.get('role') == 'tool'}
        if task['marker'] not in json.dumps(messages, ensure_ascii=False):
            return Fixture.reply(self, request)
        group, state, git = (task['id'] + '_' + suffix for suffix in ('self', 'state', 'catalog'))
        result = object_with(history.get(state), 'mcp_live_statuses')
        if 'mcp_live_statuses' in result:
            actual = {row['name']: (row['status'], row['tool_count']) for row in result['mcp_live_statuses']
                      if row['name'] in ('git', 'lsp', 'scrapling')}
            assert actual == {'git': ('on_demand', 6), 'lsp': ('on_demand', 9), 'scrapling': ('on_demand', 13)}, actual
            self.probed_states = actual
        if getattr(self, 'probed_states', None) and 'mcp__git__git_status' in names:
            self.found_git_directly = True
            return Fixture.reply(self, request)
        if getattr(self, 'probed_states', None) and git not in history and 'load_tool_family' in names:
            choice = git, 'load_tool_family', {'family': 'mcp__git'}
        elif 'inspect_crabot' in names and state not in history:
            choice = state, 'inspect_crabot', {'view': 'status'}
        elif group not in history and 'load_tool_family' in names:
            choice = group, 'load_tool_family', {'family': 'crabot'}
        else:
            return Fixture.reply(self, request)
        call_id, name, args = choice
        frame = {'role': 'assistant', 'tool_calls': [{
            'index': 0, 'id': call_id, 'type': 'function',
            'function': {'name': name, 'arguments': json.dumps(args, ensure_ascii=False)},
        }]}
        common = {'id': 'chatcmpl-p62-' + uuid.uuid4().hex, 'object': 'chat.completion.chunk',
                  'created': int(time.time()), 'model': MODEL}
        return [{**common, 'choices': [{'index': 0, 'delta': delta, 'finish_reason': end}]}
                for delta, end in ((frame, None), ({}, 'tool_calls'))]

    def verify_catalogue(self):
        self.probing = True
        try:
            self.request('offline-catalogue', False)
            assert self.probed_states and self.found_git_directly
        finally:
            self.probing = False

class CataloguedFixture(CatalogueProbe, Fixture):
    pass

STATUS_FAILURES=set()
def operational_instances(snapshot, running):
    if set(snapshot) != set(ACCOUNTS):
        return False
    return all(snapshot[account] in {'running / healthy', 'running / degraded'} if account in running
               else snapshot[account] == 'stopped' for account in ACCOUNTS)

def status():
    result = subprocess.run([CLI, 'system', 'status'], text=True, capture_output=True, timeout=15)
    if result.returncode != 0:
        diagnostic = result.stderr.strip().splitlines()[-1:] or result.stdout.strip().splitlines()[-1:]
        message = diagnostic[0][:220] if diagnostic else 'no diagnostic returned'
        if message not in STATUS_FAILURES:
            STATUS_FAILURES.add(message)
            print('CQ_POOL_STATUS_NOT_READY', result.returncode, message, flush=True)
        if result.returncode != 1:
            return {}
    return {columns[0]: columns[1] for row in result.stdout.splitlines() if len((columns := row.split('\t'))) == 4 and columns[0] in ACCOUNTS and columns[2].startswith('安装版本 ')}

def trace_tools(fixture, marker):
    directory = fixture.data / 'agent/traces/traces-v4'
    if not directory.exists() and (not directory.is_symlink()):
        return None
    assert directory.resolve(strict=True) == directory and directory.is_dir()
    paths = sorted(directory.glob('????-??-??/*.jsonl'), key=lambda path: path.stat().st_mtime_ns, reverse=True)[:18]
    for trace in paths:
        if trace.is_symlink() or not trace.is_file() or trace.stat().st_size > 2 * 1024 ** 2:
            continue
        raw = trace.read_bytes()
        if marker.encode() not in raw:
            continue
        spans = {}
        try:
            for line in raw.splitlines():
                event = json.loads(line)
                if event['type'] == 'span_upsert':
                    spans[event['span']['span_id']] = event['span']
                elif event['type'] == 'span_patch' and event['span_id'] in spans:
                    spans[event['span_id']].update(event['patch'])
        except json.JSONDecodeError:
            continue
        tools = [{**row['details'], 'trace_status': row['status']} for row in spans.values() if row['type'] == 'tool_call' and row.get('status') in {'completed', 'failed'}]
        if tools:
            return (trace.stem, tools)
    return None

def receipt(fixture, marker, commits):
    found = trace_tools(fixture, marker)
    if found is None:
        return None
    trace, tools = found
    successful = [row for row in tools if row['trace_status'] == 'completed' and row.get('is_error') is False]
    logs = [row['output_summary'] for row in successful if row['name'] == 'mcp__git__git_log']
    if not all((any((commit in line for line in logs)) for commit in commits)):
        return None
    messages = {identifier for row in successful if row['name'] == 'send_message' for identifier in re.findall('"platform_message_id"\\s*:\\s*"([a-zA-Z0-9_.:-]{8,128})"', str(row.get('output_summary', '')))}
    journal = fixture.data / 'admin/chat-delivery-journal'
    for path in sorted(journal.glob('*.json'), key=lambda item: item.stat().st_mtime_ns, reverse=True)[:45]:
        if path.is_symlink() or not path.is_file() or path.stat().st_size > 262144:
            continue
        row = json.loads(path.read_bytes())
        if row.get('platform_message_id') in messages and row.get('phase', row.get('status', row.get('state'))) == 'committed':
            return {'trace': trace, 'commits': commits, 'durable_admin_receipt': True}
    return None

def independently_fold_delivery(fixture, marker, commit_hash, subject):
    code = r"""
const fs=require('node:fs'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const [release,data,marker,commit,subject]=process.argv.slice(1),{TraceLog}=require(release+'/crabot-agent/dist/core/trace-log.js');
const log=new TraceLog('/unused'),base=data+'/agent/traces/traces-v4',matches=[];
for(const day of fs.readdirSync(base).filter(n=>/^\d{4}-\d{2}-\d{2}$/.test(n)))
for(const name of fs.readdirSync(base+'/'+day).filter(n=>n.endsWith('.jsonl'))){
 const file=base+'/'+day+'/'+name,folded=log.foldFile(file);
 if(!folded?.ended||folded.trace.status!=='completed')continue;
 const sends=folded.trace.spans.filter(s=>s.type==='tool_call'&&s.details.name==='send_message'&&JSON.parse(s.details.input_summary).content?.includes(marker));
 if(sends.length)matches.push({file,folded,sends});
}
if(matches.length===0){console.log(JSON.stringify({pending:true}));process.exit(0)}
assert.equal(matches.length,1);const {file,folded,sends}=matches[0];assert.equal(sends.length,1);
const git=folded.trace.spans.filter(s=>s.type==='tool_call'&&s.details.name==='mcp__git__git_log');assert.equal(git.length,1);
for(const span of [git[0],sends[0]]){assert.equal(span.status,'completed');assert.equal(span.details.is_error,false)}
const summary=s=>JSON.parse(s.details.output_summary.slice(s.details.output_summary.indexOf('\n')+1));
assert.equal(summary(git[0]).log,commit+' '+subject);
const input=JSON.parse(sends[0].details.input_summary),message=summary(sends[0]);
assert.equal(input.channel_id,'admin-web');assert.equal(input.session_id,'admin-chat');
const journals=fs.readdirSync(data+'/admin/chat-delivery-journal').filter(n=>n.endsWith('.json')).map(n=>{
 const file=data+'/admin/chat-delivery-journal/'+n;return {file,row:JSON.parse(fs.readFileSync(file))};
}).filter(x=>x.row.platform_message_id===message.platform_message_id);
assert.equal(journals.length,1);assert.equal(journals[0].row.state,'committed');
assert.ok(JSON.stringify(journals[0].row.finalized_content).includes(input.content));
const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
console.log(JSON.stringify({installed_TraceLog_foldFile:true,trace_id:folded.trace.trace_id,trace_sha256:sha(file),
 journal_sha256:sha(journals[0].file),journal_state:'committed',commit}));
"""
    def read():
        result=subprocess.run([str(RELEASE/'.product-runtime/node/bin/node'),'-e',code,
            str(RELEASE),str(fixture.data),marker,commit_hash,subject],text=True,capture_output=True,timeout=15)
        if result.returncode:
            emit('CRABOT_X64_DIAGNOSTIC',{'name':'independent-terminal-reader','stderr_tail':result.stderr[-3000:]})
            result.check_returncode()
        value=json.loads(result.stdout)
        return None if value.get('pending') is True else value
    return wait_for(read,'original trace ended and delivery committed',30,.3)

def wait_returned():

    def settled():
        state = rows()
        return not any(kind in ('domain','commitment') or kind=='work_slot' and item.get('lease') or kind=='pool_lease' and item['kind']=='work' for kind,item in state) and not inventory() and not list((STATE/'plans').glob('deletion-source-*')) and not list((STATE/'domain-gc').glob('*.json'))
    wait_for(settled, 'work quota and original metadata returned', 82, 0.95)

def verify_reused_slots(previous, current):
    assert len(previous) == len(current) == 2
    def slots(proofs):
        return {slot['baseline_id']: commitment['resources'] for _,commitment,slot,_ in proofs}
    assert len(slots(previous)) == 2 and slots(previous) == slots(current)
    domain_ids = {domain['domain_id'] for domain,_,_,_ in previous + current}
    lease_ids = {slot['lease']['lease_id'] for _,_,slot,_ in previous + current}
    assert len(domain_ids) == len(lease_ids) == 4

def git_round(pair, number):
    gates = [GitReadGate(fixture, 12000000 + secrets.randbelow(900000)) for fixture in pair]
    previous = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(fixture.request, TAG + '-round-' + str(number), True, None, [(gate.repo, gate.commit)])
                   for fixture, gate in zip(pair, gates)]
        try:
            def both_arrived():
                for future in futures:
                    if future.done():future.result()
                return all(gate.arrived() for gate in gates)
            wait_for(both_arrived, 'two actual Git readers held concurrently', 75, .1)
            previous = [work_proof(rows(), fixture) for fixture in pair]
            kernel = []
            for proof in previous:
                pids = read_git_processes(proof)
                assert len(pids) == 1
                pid = pids[0]
                policy = Path('/proc', str(pid), 'attr/current').read_text().strip()
                assert policy.endswith('(enforce)')
                group = Path('/sys/fs/cgroup') / proof[2]['parent']['cgroup_path'].lstrip('/')
                caps = {key: (group / key).read_text().strip() for key in ('cpu.max', 'memory.max', 'memory.swap.max', 'pids.max')}
                domain, commitment, slot = proof[:3]
                assert slot['lease']['resources'] == commitment['resources']
                expected = {**slot['parent'],
                            'memory_bytes': slot['parent']['memory_bytes'] + commitment['resources']['memory_bytes'],
                            'pids': slot['parent']['pids'] + commitment['resources']['pids']}
                plan = json.loads((STATE / 'plans' / ('domain-' + domain['domain_id'] + '.json')).read_bytes())
                roles = {}
                for role, limit in plan['roles'].items():
                    parent = Path('/sys/fs/cgroup') / limit['cgroup_path'].lstrip('/')
                    actual = {key: (parent / key).read_text().strip()
                              for key in ('cpu.max', 'memory.max', 'memory.swap.max', 'pids.max')}
                    roles[role] = {'expected': limit, 'actual': actual}
                snapshot = {'pid': pid, 'domain': domain['domain_id'], 'slot': slot['baseline_id'],
                            'resources': commitment['resources'], 'baseline': slot['parent'],
                            'expected_active_parent': expected, 'limits': caps, 'apparmor': policy,
                            'roles': roles}
                # Preserve the actual kernel readback even if an assertion rejects it.
                with (HERE / ('kernel-' + domain['domain_id'] + '.json')).open('x') as output:
                    json.dump(snapshot, output, indent=2)
                    output.flush()
                    os.fsync(output.fileno())
                for description, limit, actual in [('active slot B+C', expected, caps),
                        *((role, row['expected'], row['actual']) for role, row in roles.items())]:
                    assert actual['memory.max'] == str(limit['memory_bytes']), (description, actual, limit)
                    assert actual['pids.max'] == str(limit['pids']), (description, actual, limit)
                    assert actual['memory.swap.max'] == '0', (description, actual)
                    quota, period = map(int, actual['cpu.max'].split())
                    assert quota * 10**9 == limit['nano_cpus'] * period, (description, actual, limit)
                kernel.append(snapshot)
        finally:
            for gate in gates:
                gate.release()
        tasks = [future.result(timeout=65) for future in futures]
    delivered = [wait_for(lambda f=fixture, t=task, g=gate: receipt(f, t['marker'], [g.commit]),
                          'durable Git delivery', 30, .3) for fixture, task, gate in zip(pair, tasks, gates)]
    independent=[]
    for fixture,task,gate in zip(pair,tasks,gates):
        commit_hash=subprocess.check_output(['/usr/bin/sudo','-n','-H','-u',fixture.name,'--','/usr/bin/git',
            '-C',str(fixture.work/gate.repo),'rev-parse','--short','HEAD'],text=True,timeout=5).strip()
        independent.append(independently_fold_delivery(fixture,task['marker'],commit_hash,gate.commit))
    wait_returned()
    for proof in previous:
        was_released(proof, rows(), None)
    return previous, {'actual_concurrent_git': kernel, 'deliveries': delivered,
                      'independent_committed_deliveries':independent,'online_work_zero': True}
