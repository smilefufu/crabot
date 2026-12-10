class ShellFixture(Fixture):
    def __init__(self, account):
        super().__init__(account)
        self.case = {
            'marker': 'P59-AUTHENTIC-BASH-FIXTURE',
            'command': "test ! -e /home/cqp100-b && test ! -e /var/run/docker.sock || exit 76\nprintf '%s\\n' 'sandbox shared artifact' > p62-visible.txt\nprintf '%s\\n' 'sandbox stdout marker'\nsleep 145\nprintf '%s\\n' 'unexpected late write' > p62-late.txt",
            'kill_allowed': threading.Event(),
            'dispatch': False,
            'invoked': False,
            'observed_output': False,
            'finished': False,
        }

    def begin_shell(self):
        text = ('P59-AUTHENTIC-BASH-FIXTURE 请派一个内置 Worker，使用 Bash 在自己的默认任务目录写入'
                ' p62-visible.txt 并打印验收标记。等命令转后台以后读取 Output，然后用 Kill 停止该命令。'
                '这是独立环境中已授权的合成测试，不要访问其它目录。')
        boundary = 'cq-p62-' + uuid.uuid4().hex
        pairs = [('request_id', str(uuid.uuid4())), ('text', text)]
        body = ''.join(f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'
                       for key, value in pairs) + f'--{boundary}--\r\n'
        self.api('POST', '/chat/messages', body.encode(), 'multipart/form-data; boundary=' + boundary)

    def reply(self, request):
        case = self.case
        messages = request.get('messages', [])
        names = {row.get('function', {}).get('name') for row in request.get('tools', [])}
        history = {row.get('tool_call_id'): str(row.get('content', '')) for row in messages if row.get('role') == 'tool'}
        text = json.dumps(messages, ensure_ascii=False)
        choice = None
        content = ''
        if not names and 'verdict' in text and 'issues' in text:
            content = '{"verdict":"allow","issues":[]}'
        elif 'Bash' in names and 'finish_task' in names and case['marker'] in text:
            bash, output, kill = ('cq_p59_bash', 'cq_p59_output', 'cq_p59_kill')
            bash_text = history.get(bash, '')
            entity = re.search(r'shell_[a-f0-9-]{36}', bash_text)
            if not case['invoked']:
                case['invoked'] = True
                choice = (bash, 'Bash', {'command': case['command']})
            elif entity:
                case['entity'] = entity.group(0)
                if not case.get('output_requested'):
                    case['output_requested'] = True
                    choice = (output, 'Output', {'entity_id': case['entity']})
                elif 'sandbox stdout marker' in history.get(output, '') and not case.get('kill_requested'):
                    case['observed_output'] = True
                    case['kill_allowed'].wait(timeout=55)
                    if case['kill_allowed'].is_set():
                        case['kill_requested'] = True
                        choice = (kill, 'Kill', {'entity_id': case['entity']})
                elif '已核实原受管 Bash 工作域停止' in history.get(kill, ''):
                    case['confirmed_kill'] = True
                    case['finished'] = True
                    choice = ('cq_p59_finish', 'finish_task', {'outcome': 'completed', 'summary': '原目录文件和精确停止已核对'})
                elif kill in history:
                    case['tool_failed'] = 'kill'
            elif bash in history:
                if 'startup capacity probe delivered' in bash_text:
                    case['foreground_delivered'] = True
                    choice = ('cq_p59_finish', 'finish_task', {'outcome':'completed','summary':'启动占用验收文件已交付'})
                else:
                    case['tool_failed'] = 'bash'
                outcomes = ('执行额度不足', '无法核验', '尚未确认', '未就绪', 'WORKSPACE_', 'CAPACITY_WAIT', 'NOT_READY', 'OUTCOME_UNKNOWN')
                case['fixed_errors'] = [value for value in outcomes if value in bash_text]
        elif 'spawn_worker' in names and case['marker'] in text and not case['dispatch']:
            case['dispatch'] = True
            choice = ('cq_p59_spawn', 'spawn_worker', {'title': '独立工作区的受管 Bash 验收', 'impl': 'builtin',
                       'prompt': case['marker'] + ' 在你本人的默认任务目录使用 Bash 写入 p62-visible.txt，打印标记。'
                                                  '同一 Bash 转后台后用 Output 读标记，再用 Kill 停止。'},
                      )
        elif 'send_message' in names and case.get('confirmed_kill') and not case.get('manager_replied'):
            case['manager_replied'] = True
            choice = ('cq_p59_delivered', 'send_message', {'channel_id': 'admin-web', 'session_id': 'admin-chat',
                       'content': '原任务目录已有结果，后台进程已经停止。', 'content_type': 'text', 'post_send_action': 'none'})
        delta = {'role': 'assistant', 'content': content}
        finish = 'stop'
        if choice is not None:
            call_id, name, params = choice
            delta = {'role': 'assistant', 'tool_calls': [{'index': 0, 'id': call_id, 'type': 'function',
                     'function': {'name': name, 'arguments': json.dumps(params, ensure_ascii=False)}}]}
            finish = 'tool_calls'
        common = {'id': 'chatcmpl-p62-' + uuid.uuid4().hex, 'object': 'chat.completion.chunk',
                  'created': int(time.time()), 'model': MODEL}
        return [{**common, 'choices': [{'index': 0, 'delta': row, 'finish_reason': reason}]}
                for row, reason in ((delta, None), ({}, finish))]

def core_snapshot():
    state = current_cores(rows())
    assert set(state) == set(ACCOUNTS.values()) and all(row["phase"] == "running" for row in state.values())
    return {uid: {"birth": row["birth"], "limits": core_limits(row)} for uid, row in state.items()}

def parent_limits(directory):
    return {field: (directory / field).read_text().strip()
            for field in ("memory.max", "memory.swap.max", "pids.max", "cpu.max", "cpu.weight")}

def work_snapshot(fixture):
    proof = work_proof(rows(), fixture)
    domain, commitment, slot, _ = proof
    parent = CGROUP / slot["parent"]["cgroup_path"].lstrip("/")
    budget = commitment["resources"]
    limits = parent_limits(parent)
    assert budget == WORK
    assert limits["memory.max"] == str(WORK["memory_bytes"] + BASE_SLOT["memory_bytes"])
    assert limits["pids.max"] == str(WORK["pids"] + BASE_SLOT["pids"])
    assert limits["memory.swap.max"] == "0"
    return proof, {"domain": domain["domain_id"], "slot": slot["baseline_id"],
                   "lease": slot["lease"]["lease_id"], "resources": budget, "kernel_limits": limits}

def return_check(proof):
    was_released(proof, rows(), None)
    slot = proof[2]
    parent = CGROUP / slot["parent"]["cgroup_path"].lstrip("/")
    assert parent_limits(parent)["memory.max"] == str(BASE_SLOT["memory_bytes"])
    assert parent_limits(parent)["pids.max"] == str(BASE_SLOT["pids"])

def agent_birth(fixture):
    agent, = [item for item in fixture.api("GET", "/modules")["modules"] if item["module_id"] == "crabot-agent"]
    pid = agent["pid"]
    proc = Path("/proc") / str(pid)
    assert type(pid) is int and pid > 1 and proc.stat().st_uid == fixture.uid
    return pid, (proc / "stat").read_text().rpartition(") ")[2].split()[19]

NODE_SAMPLE = r"""
const fs = require('node:fs');
const {spawn} = require('node:child_process');
const {setTimeout: wait} = require('node:timers/promises');
const exe = process.execPath;
const uid = process.getuid();
if (uid !== 62178 || fs.readFileSync('/proc/self/attr/current', 'utf8').trim() !== 'crabot-sandbox-v1 (enforce)') process.exit(76);
const run = (command, args) => new Promise(resolve => {
  const child = spawn(command, args, {stdio: 'ignore'});
  child.once('error', error => resolve({error:error.code}));
  child.once('exit', (code, signal) => resolve({code, signal}));
});
async function main() {
  fs.writeFileSync('p119lup9tt3c-resource-marker.txt','authorized bounded Work probe\n',{flag:'wx'});
  for (let i=0; i<150 && !fs.existsSync('p119lup9tt3c-limit-go'); i++) await wait(250);
  if (!fs.existsSync('p119lup9tt3c-limit-go')) process.exit(75);

  const cpu = 'let sum=0; const end=Date.now()+2200; for(let i=0;i<40000&&Date.now()<end;i++){for(let j=0;j<160000;j++){sum+=Math.sqrt(j+i);}} process.stdout.write(String(sum));';
  const cpuOutcomes = await Promise.all([run(exe,['-e',cpu]),run(exe,['-e',cpu])]);
  if (!cpuOutcomes.every(outcome=>outcome.code===0)) process.exit(77);

  let refused = null;
  const sleepers = [];
  const completions = [];
  try {
    for (let i=0; i<228; i++) {
      let child;
      try {child=spawn('/bin/sleep',['5'],{stdio:'ignore'});}
      catch (error) {refused=error.code; break;}
      const completion = new Promise(resolve=>{
        child.once('error',()=>resolve());
        child.once('exit',()=>resolve());
      });
      const outcome=await new Promise(resolve=>{
        child.once('error',error=>resolve(error.code));
        child.once('spawn',()=>resolve(null));
      });
      if (outcome!==null) {refused=outcome; break;}
      sleepers.push(child);
      completions.push(completion);
    }
  } finally {
    for (const child of sleepers) if (child.exitCode===null && child.signalCode===null) child.kill('SIGTERM');
    await Promise.all(completions);
  }

  const memoryChild = 'const keep=[]; for(let i=0;i<48;i++) keep.push(Buffer.alloc(33554432,70)); setTimeout(()=>process.exit(0),250);';
  const memory = await run(exe,['-e',memoryChild]);
  fs.writeFileSync('p119lup9tt3c-limit-result.json',JSON.stringify({cpu_children:2,pids_refused:refused,
    bounded_processes:sleepers.length,memory}),{flag:'wx'});
}
main().catch(()=>process.exitCode=78);
"""

def start_limit_shell(a):
    import shlex
    a.case["command"] = (
        "printf '%s\\n' 'sandbox stdout marker'\n"
        + "/opt/crabot-runtime/bin/node -e " + shlex.quote(NODE_SAMPLE)
        + "\nstatus=$?\nprintf 'sample_exit=%s\\n' \"$status\"\nsleep 62"
    )
    boundary="cq-p119lup9tt3c-limits-" + uuid.uuid4().hex
    text=a.case["marker"]+" 请在本人测试工作区用内置 Worker 和 Bash 运行这次固定的有限资源验收。"
    fields=(("request_id",str(uuid.uuid4())),("text",text))
    body="".join(f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'
                 for key,value in fields)+f"--{boundary}--\r\n"
    a.api("POST","/chat/messages",body.encode(),"multipart/form-data; boundary="+boundary)

def shell_proof(a):
    item = exact_domain(rows(),a.owner_id)
    if not item or not item["execution_id"].startswith("builtin-shell-"):
        return None
    files = list((a.work/"tasks").glob("w-*/p119lup9tt3c-resource-marker.txt"))
    if len(files)!=1:
        return None
    file=files[0]
    assert file.resolve(strict=True)==file and file.stat().st_uid==a.uid and file.stat().st_size<150
    assert file.read_text()=="authorized bounded Work probe\n"
    proof, observed = work_snapshot(a)
    assert proof[0]["domain_id"]==item["domain_id"]
    work, = [child for child in proof[3] if child[1].parent.name.endswith("-work.slice")]
    return proof,observed,work,file

def counters(path):
    outcome={}
    for f,keys in (("cpu.stat",("usage_usec","nr_throttled","throttled_usec")),
                   ("memory.events",("max","oom","oom_kill")),("pids.events",("max",))):
        raw=dict(row.split() for row in (path/f).read_text().splitlines())
        outcome[f]={key:int(raw[key]) for key in keys}
    outcome["memory.peak"]=int((path/"memory.peak").read_text())
    outcome["pids.current"]=int((path/"pids.current").read_text())
    return outcome

def permit_sample(a, ready):
    launch=ready.with_name("p119lup9tt3c-limit-go")
    assert not launch.exists() and not launch.is_symlink()
    writer="import os,sys; fd=os.open(sys.argv[1],os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600); os.close(fd)"
    cmd=["/usr/bin/sudo","-n","-H","-u",a.name,"--","/usr/bin/python3","-I","-B","-c",writer,str(launch)]
    subprocess.run(cmd,check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=5)
    assert launch.stat().st_uid==a.uid

def qualify(a,b):
    result={"sibling":None,"workload":None}
    start_limit_shell(a)

    def a_ready():
        if a.case.get("tool_failed"):
            return "shell_start_refused"
        return shell_proof(a)

    prepared=wait_for(a_ready,"formal Worker start and in-domain readiness marker",95,.25)
    if prepared=="shell_start_refused":
        result["code"]="shell_start_refused"
        result["shell_fixed_errors"]=a.case.get("fixed_errors",[])
        return result
    a_proof,resource,work,ready=prepared
    pid, path,limits=work
    assert limits == {"memory.max": "1342177280", "memory.swap.max": "0",
                      "cpu.max": "150000 100000", "pids.max": "192"}
    assert Path("/proc",str(pid),"attr/current").read_text().strip()=="crabot-sandbox-v1 (enforce)"
    available=int(re.search(r"^MemAvailable:\s+(\d+) kB$",Path("/proc/meminfo").read_text(),re.M)[1])
    assert available>=4*1024**2
    agent_identities={fx.uid:agent_birth(fx) for fx in (a,b)}
    core_generations=core_snapshot()
    gate=GitReadGate(b,1060000+secrets.randbelow(500000))
    sibling=None
    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as executor:
        git=executor.submit(b.request,"during-cgroup-limit-check",True,None,[(gate.repo,gate.commit)])
        try:
            window=time.monotonic()+21
            while time.monotonic()<window and not git.done():
                if gate.arrived():
                    sibling=work_proof(rows(),b)
                    assert used(rows(),"commitment")=={key:2*WORK[key] for key in WORK}
                    break
                time.sleep(.1)
            assert sibling is not None, "the sibling must have live Git before the limit samples"
            initial=counters(path)
            assert shell_proof(a)[0][0]["domain_id"]==a_proof[0]["domain_id"]
            permit_sample(a,ready)
            print("CQ_LIMITS_WORK_BOUND",json.dumps({"work":limits,"sibling_git_live":sibling is not None}),flush=True)
            end=time.monotonic()+22
            final=initial
            observed=None
            while time.monotonic()<end:
                try:
                    final=counters(path)
                except FileNotFoundError:
                    break
                receipts=ready.with_name("p119lup9tt3c-limit-result.json")
                if receipts.is_file():
                    assert receipts.resolve(strict=True)==receipts and receipts.stat().st_uid==a.uid
                    assert receipts.stat().st_size<=2048
                    try:
                        observed=json.loads(receipts.read_bytes())
                        break
                    except json.JSONDecodeError:
                        pass
                time.sleep(.045)
            if sibling:
                same_work(sibling,work_proof(rows(),b))
                assert read_git_processes(sibling)
            result["workload"]={"original_domain":a_proof[0]["domain_id"],"limit":limits,"start":initial,
                                "finish":final,"program_result":observed,"release_resources":resource["resources"],
                                "cpu_throttled_delta":final["cpu.stat"]["nr_throttled"]-initial["cpu.stat"]["nr_throttled"],
                                "pids_refused_delta":final["pids.events"]["max"]-initial["pids.events"]["max"],
                                "cgroup_oom_kill_delta":final["memory.events"]["oom_kill"]-initial["memory.events"]["oom_kill"],
                                "same_live_core_and_agent":core_snapshot()==core_generations and
                                    {fx.uid:agent_birth(fx) for fx in (a,b)}==agent_identities}
            print("CQ_LIMITS_WORK_RESULT",json.dumps({k:v for k,v in result["workload"].items() if k.endswith("_delta")}),flush=True)
        finally:
            gate.release()
        try:
            call=git.result(timeout=27)
            durable=wait_for(lambda:receipt(b,call["marker"],[gate.commit]),
                              "sibling native Git and durable chat receipt",15,.25)
            result["sibling"]={"same_dom_with_live_git_during_test":sibling is not None,
                                "durable_git":durable,"git_tool_result":call["git_verified"]}
        except (RuntimeError, TimeoutError):
            result["sibling"]={"same_dom_with_live_git_during_test":sibling is not None,"durable_git":None}
    a.case["kill_allowed"].set()
    # During OOM, the original work may legitimately close before the fixture's requested stop.
    try:
        wait_returned()
        return_check(a_proof)
        result["all_work_returned_while_cores_live"]=core_snapshot()==core_generations
    except (AssertionError, RuntimeError):
        result["all_work_returned_while_cores_live"]=False
    return result
