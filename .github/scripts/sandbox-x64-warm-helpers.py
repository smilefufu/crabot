
BOOT="crabot-execution-boot.service"
SERVER="crabot-execution-server.service"
ROOT_CONTROL="crabot-execution.service"
ENGINE="crabot-execution-engine.service"
UPLINK="crabot-execution-uplink.service"

def ctl(*args,timeout=60):
    return subprocess.check_output(["/usr/bin/systemctl",*args],text=True,timeout=timeout).strip()

def unit(name,*properties):
    return dict(line.split("=",1) for line in ctl("show",name,*["-p"+p for p in properties]).splitlines())

def protected_status():
    return subprocess.run([CLI,"system","status"],text=True,capture_output=True,timeout=35)

def phases():
    return {uid:row["phase"] for uid,row in current_cores(rows()).items()}

def boot_ready():
    boot=Path("/proc/sys/kernel/random/boot_id").read_text().strip()
    record=json.loads(Path("/var/lib/crabot-execution/boot-recovery.json").read_bytes())["current"]
    return record["binding"]["boot_id"]==boot and record["binding"]["core_id"]==SEAL and record["phase"]=="prepared" and len(record["steps"])==13 and phases()=={62178:"running",62179:"idle"}

def login(fixture, ready=True):
    secret=LAB/fixture.name/"fixture-password-rotated"
    assert secret.resolve(strict=True)==secret and secret.stat().st_uid==0 and secret.stat().st_mode&0o077==0
    def entry():
        try:
            return fixture.api("POST","/auth/login",{"password":secret.read_text().strip()})["token"]
        except (ConnectionError,urllib.error.URLError):
            return None
    fixture.token=wait_for(entry,"new test Admin listener "+fixture.name,42,.45)
    if ready:fixture.ready()

def status(fixture):
    return fixture.api("GET","/execution-protection/status")

def validate_work_empty():
    zero_work(rows())
    assert not inventory()

def refused_new_chat(fixture):
    headers={"Authorization":"Bearer "+fixture.token}
    content_type="multipart/form-data"
    boundary="cq-shared-failure-"+uuid.uuid4().hex
    marker="CQ-runtime-failure-no-replay-"+TAG+"-"+fixture.name
    fields={"request_id":str(uuid.uuid4()),"text":marker}
    raw="".join(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n' for k,v in fields.items())
    headers["Content-Type"]=content_type+"; boundary="+boundary
    endpoint=f"http://127.0.0.1:{fixture.api_port}/api/chat/messages"
    request=urllib.request.Request(endpoint,data=(raw+"--"+boundary+"--\r\n").encode(),headers=headers,method="POST")
    try:
        with fixture.opener.open(request,timeout=18):
            raise RuntimeError("new business was unexpectedly accepted")
    except urllib.error.HTTPError as error:
        body=json.loads(error.read(4096))
        assert error.code==503 and body["code"]=="EXECUTION_PROTECTION_UNAVAILABLE", (error.code,body)
        return {"http":error.code,"reason":body["code"],"marker":marker}

RUNTIME_EVENTS=[]

def mark(phase, data):
    RUNTIME_EVENTS.append({"phase":phase,**data})
    print("CQ_RUNTIME_REPAIR "+json.dumps({"phase":phase,**data},ensure_ascii=False),flush=True)

def trace_tools(fixture, marker):
    directory = fixture.data / "agent/traces/traces-v4"
    if not directory.exists() and not directory.is_symlink():
        return None
    assert directory.resolve(strict=True) == directory and directory.is_dir()
    paths = sorted(directory.glob("????-??-??/*.jsonl"), key=lambda path: path.stat().st_mtime_ns, reverse=True)[:18]
    for trace in paths:
        if trace.is_symlink() or not trace.is_file() or trace.stat().st_size > 2 * 1024**2:
            continue
        raw = trace.read_bytes()
        if marker.encode() not in raw:
            continue
        spans = {}
        try:
            for line in raw.splitlines():
                event = json.loads(line)
                if event["type"] == "span_upsert":
                    spans[event["span"]["span_id"]] = event["span"]
                elif event["type"] == "span_patch" and event["span_id"] in spans:
                    spans[event["span_id"]].update(event["patch"])
        except json.JSONDecodeError:
            continue
        tools = [{**row["details"], "trace_status": row["status"]} for row in spans.values()
                 if row["type"] == "tool_call" and row.get("status") in {"completed", "failed"}]
        if tools:
            return trace.stem, tools
    return None

def receipt(fixture, marker, commits):
    found = trace_tools(fixture, marker)
    if found is None:
        return None
    trace, tools = found
    successful = [row for row in tools if row["trace_status"] == "completed" and row.get("is_error") is False]
    logs = [row["output_summary"] for row in successful if row["name"] == "mcp__git__git_log"]
    if not all(any(commit in line for line in logs) for commit in commits):
        return None
    messages = {identifier for row in successful if row["name"] == "send_message"
                for identifier in re.findall(r'"platform_message_id"\s*:\s*"([a-zA-Z0-9_.:-]{8,128})"',
                                             str(row.get("output_summary", "")))}
    journal = fixture.data / "admin/chat-delivery-journal"
    for path in sorted(journal.glob("*.json"), key=lambda item: item.stat().st_mtime_ns, reverse=True)[:45]:
        if path.is_symlink() or not path.is_file() or path.stat().st_size > 262144:
            continue
        row = json.loads(path.read_bytes())
        if row.get("platform_message_id") in messages and row.get("phase", row.get("status", row.get("state"))) == "committed":
            return {"trace": trace, "commits": commits, "durable_admin_receipt": True}
    return None




def only_a(action, *args):
    return subprocess.run(as_owner(A) + [action, *args], text=True, capture_output=True, timeout=135)


def selected_units():
    return {name: unit(name, "MainPID", "InvocationID", "ActiveState", "SubState")
            for name in (BOOT, SERVER, ROOT_CONTROL, ENGINE, UPLINK)}


def idle():
    return phases() == {62178: "idle", 62179: "idle"}


def all_work_returned():
    data = rows()
    return not domains_active(data) and not inventory() and not any(
        kind == "commitment" or (kind == "work_slot" and item.get("lease")) for kind, item in data)


def unsettled():
    response = protected_status()
    return response.returncode == 1 and any(line.startswith(A + "\t失败：本人旧沙盒工作尚未收口")
                                            for line in response.stdout.splitlines())


def retained(domain_id):
    data = rows()
    domain, = domains_active(data)
    assert domain["domain_id"] == domain_id and domain["state"] == "unknown" and domain["stop_requested"]
    charge, = [item for kind, item in data if kind == "commitment"]
    lease, = [item["lease"] for kind, item in data if kind == "work_slot" and item.get("lease")]
    assert charge["commitment_id"] == domain["commitment_id"] and lease["domain_id"] == domain_id
    return domain, charge, lease
