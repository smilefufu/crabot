"""Qualified headed Scrapling, actual Admin UI and original native renderer boundaries."""
from pathlib import Path
import hashlib, json, os
HERE = Path('/var/lib/crabot-x64-qualification')
CASE = json.loads((HERE / 'input.json').read_bytes())
base = (HERE / 'base-guest.py').read_bytes()
assert hashlib.sha256(base).hexdigest() == CASE['base_guest_sha256']
marker = b"\nstep = 'guest_preflight'"
assert base.count(marker) == 1
exec(compile(base.split(marker)[0], str(HERE / 'base-guest.py'), 'exec'), globals())
load_fixture()
launch = {'machine': CASE['machine_id'], 'seal': SEAL, 'boot': Path('/proc/sys/kernel/random/boot_id').read_text().strip()}
observers = (HERE / 'desktop-observers.py').read_bytes()
assert hashlib.sha256(observers).hexdigest() == CASE['desktop_observers_sha256']
exec(compile(observers, str(HERE / 'desktop-observers.py'), 'exec'), globals())

def zero_work(state):
    assert not domains_active(state) and not any(kind == 'commitment' or kind == 'work_slot' and item.get('lease') for kind, item in state)

def sign_in(fixture):
    key=LAB/fixture.name/'fixture-password-rotated'
    assert key.resolve(strict=True)==key and key.stat().st_uid==0 and 20<=key.stat().st_size<=128
    def connect():
        try:
            return fixture.api('POST','/auth/login',{'password':key.read_text().strip()})['token']
        except (ConnectionError,urllib.error.URLError):
            return None
    fixture.token=wait_for(connect,'original authenticated Admin after whole-machine recovery',42,.5)
    fixture.ready()


def handler_source():
    return '''
import http.server
import os
import time

class QualificationPage(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == '/qualification-click':
            self.send_response(204)
            self.end_headers()
            print('clicked', flush=True)
            return
        if self.path != '/qualification':
            self.send_error(404)
            return
        body = b'<html><body style="margin:0;background:#15c888"><section style="background:#234fdc;width:46vw;height:90vh;float:right"></section><p style="padding:30px">Crabot-P125H47QNUDWS-managed-Chromium-local-page</p><script>document.body.addEventListener("click",()=>fetch("/qualification-click",{keepalive:true}))</script></body></html>'
        self.send_response(200)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        print('served', flush=True)

    def log_message(self, *_):
        pass

with http.server.HTTPServer(('127.0.0.1', 0), QualificationPage) as server:
    print(server.server_port, flush=True)
    server.timeout = .5
    end = time.monotonic() + 65
    while time.monotonic() < end:
        server.handle_request()
'''


def protected_browser_call(a, b):
    original = a.reply
    session_id = 'cq_p125h47qnudws_viewer_postboot_retry_admission_stop'
    marker = 'Crabot-P125H47QNUDWS-managed-Chromium-local-page'
    state = {'opened': False, 'fetch': False, 'result': False}
    proof_error = None
    proof = None
    page_location = {}
    listen_ready = threading.Event()
    viewer_interacting = threading.Event()
    chosen_send = threading.Event()
    observations = {}

    def reply(request):
        task = a.job
        messages = request.get('messages', [])
        tools = {row.get('function', {}).get('name') for row in request.get('tools', [])}
        results = {row.get('tool_call_id'): row.get('content', '') for row in messages if row.get('role') == 'tool'}
        if not task or task['marker'] not in json.dumps(messages, ensure_ascii=False):
            return Fixture.reply(a, request)
        begin, fetch = (task['id'] + '_' + suffix for suffix in ('open', 'fetch'))
        target = 'mcp__scrapling__'
        if fetch in results:
            state['result'] = marker in str(results[fetch])
            if not state['result']:
                print('CQ_P74_PAGE_DIAGNOSTIC', str(results[fetch]).strip().splitlines()[-1][:220], flush=True)
            sent = task['id'] + '_sent'
            if sent in results and not object_with(results[sent], 'platform_message_id'):
                return [{'id': 'chatcmpl-causal-' + uuid.uuid4().hex, 'object': 'chat.completion.chunk',
                         'created': int(time.time()), 'model': MODEL,
                         'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'stop'}]}]
            if not chosen_send.is_set() and 'send_message' in tools:
                assert viewer_interacting.wait(35), 'No ordinary viewer interaction near delivery'
                chosen_send.set()
                print('CQ_CAUSAL_SEND_OFFERED',json.dumps({'wall_epoch_ns':time.time_ns()}),flush=True)
            return Fixture.reply(a, request)
        elif begin in results:
            if object_with(results[begin], 'session_id').get('session_id') != session_id:
                last = str(results[begin]).strip().splitlines()[-1][:220]
                print('CQ_P74_BROWSER_LAUNCH_DIAGNOSTIC', last, flush=True)
                return Fixture.reply(a, request)
            if not listen_ready.wait(22):
                return Fixture.reply(a, request)
            state['opened'] = True
            state['fetch'] = True
            selected = fetch, target + 'session_fetch', {
                'session_id': session_id, 'url': page_location['url'],
                'extraction_type': 'text', 'main_content_only': False,
                'wait': 250, 'timeout': 9000, 'google_search': False,
            }
        else:
            selected = begin, target + 'open_session', {'session_id': session_id, 'session_type': 'dynamic', 'headless': False}
        call_id, name, args = selected
        if name not in tools:
            search = call_id + '_discover'
            if search in results or 'search_tools' not in tools:
                return Fixture.reply(a, request)
            call_id, name, args = search, 'search_tools', {'query': name, 'limit': 1}
        frame = {'role': 'assistant', 'tool_calls': [{
            'index': 0, 'id': call_id, 'type': 'function',
            'function': {'name': name, 'arguments': json.dumps(args)},
        }]}
        common = {'id': 'chatcmpl-p62-' + uuid.uuid4().hex, 'object': 'chat.completion.chunk',
                  'created': int(time.time()), 'model': MODEL}
        return [{**common, 'choices': [{'index': 0, 'delta': delta, 'finish_reason': end}]}
                for delta, end in ((frame, None), ({}, 'tool_calls'))]

    a.reply = reply
    neighbor_gate = GitReadGate(b, 15011)
    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            page_call = pool.submit(a.request, 'p125h47qnudws-real-desktop-postboot-retry-admission-stop', False)
            git_call = pool.submit(b.request, 'p125h47qnudws-git-beside-real-desktop-postboot-retry-admission-stop', True, None,
                                   [(neighbor_gate.repo, neighbor_gate.commit)])
            first = wait_for(lambda: exact_domain(rows(), a.owner_id), 'real confined Scrapling domain', 60)
            assert first['execution_id'].startswith('mcp-')
            work = work_proof(rows(), a)
            work_pid = int(subprocess.check_output(DOCKER + [
                'inspect', '--format', '{{.State.Pid}}', 'sandbox-' + first['sandbox_id'],
            ], text=True, timeout=7))
            group, = [group for pid, group, _ in work[3] if pid == work_pid]
            page_server = start_test_page(work_pid, a)
            try:
                port = int(fixture_output(page_server, 6))
                assert 1024 < port <= 65535
                assert Path('/proc', str(page_server.pid), 'ns/net').stat().st_ino == Path('/proc', str(work_pid), 'ns/net').stat().st_ino
                assert Path('/proc', str(page_server.pid)).stat().st_uid == a.uid
                page_location['url'] = f'http://127.0.0.1:{port}/qualification'
                listen_ready.set()
                assert fixture_output(page_server, 32) == 'served', 'No browser HTTP receipt'
                print('CQ_P74_LOOPBACK_HTTP_SERVED', flush=True)
                package = packaged_chromium(work_pid)
                previous = None
                def watch():
                    nonlocal previous
                    result = capture_chromium(work_pid, group, a, b.name, observations, package)
                    if result is None:
                        previous = None
                        return None
                    current = (result[0]['pid'], result[0]['start'], tuple(
                        sorted((item['pid'], item['start']) for item in result[1])))
                    if current == previous:
                        return result
                    previous = current
                    return None
                proof = wait_for(watch, 'stable Chromium and renderer sandbox evidence', 16, .12)
                argv=Path('/proc',str(proof[0]['pid']),'cmdline').read_bytes().split(b'\0')
                assert b'--ozone-platform=x11' in argv and not any(flag.startswith(b'--headless') for flag in argv)
                wait_for(neighbor_gate.arrived, 'neighbor holds a real native Git read', 16, .18)
                neighbor = work_proof(rows(), b)
                git_pids = read_git_processes(neighbor)
                assert len(git_pids)==1 and neighbor[0]['domain_id']!=first['domain_id']
                viewer_proof=verify_real_browser_view(a,b,first,viewer_interacting)
                assert fixture_output(page_server, 5) == 'clicked', 'The synthetic page did not receive the visible click'
                viewer_proof['actual_page_click_http_receipt'] = True
                print('CQ_P125H47QNUDWS_REAL_PAGE_CLICK_RECEIPT',flush=True)
                current_neighbor=work_proof(rows(),b)
                same_work(neighbor,current_neighbor)
                assert read_git_processes(current_neighbor)==git_pids
                viewer_proof['neighbor_native_git_held_during_view']=True
                record('p125h47qnudws-real-browser-postboot-retry-admission-stop-owner-view',viewer_proof)
            except Exception as exc:
                proof_error = type(exc).__name__ + ': ' + str(exc)[:200]
                print('CQ_P125H47QNUDWS_BROWSER_OBSERVATION_FAILED',proof_error,flush=True)
            finally:
                neighbor_gate.release()
                if page_server.poll() is None:
                    page_server.terminate()
                    page_server.wait(timeout=7)
                page_server.stdout.close()
            if proof is not None:
                print('CQ_P74_NATIVE_RENDERERS_CAUGHT', json.dumps({
                    'count': len(proof[1]), 'browser_memory_cgroup': proof[0]['same_work_boundary'],
                    'inner_filters': [view['filters'] for view in proof[1]], 'independent_kernel_namespaces': True,
                }), flush=True)
            assert proof is not None and proof_error is None, proof_error
            assert Path('/proc', str(work_pid), 'attr/current').read_text().strip()=='crabot-sandbox-v1 (enforce)'
            limits,=[facts for pid, _, facts in work[3] if pid==work_pid]
            assert limits=={'memory.max':'1342177280','memory.swap.max':'0','cpu.max':'150000 100000','pids.max':'192'}
            assert state['opened'] and state['result'], state
            browser_generations=tuple((item['pid'],item['start']) for item in (proof[0],*proof[1]))
            assert all(still_running(pid,start) for pid,start in browser_generations)
            assert exact_domain(rows(),a.owner_id)['domain_id']==first['domain_id']
            cache = a.work / '.crabot-mcp/scrapling'
            assert cache.resolve(strict=True) == cache and cache.stat().st_uid == a.uid and stat.S_IMODE(cache.stat().st_mode) == 0o700
            def terminal_result():
                diagnostic = browser_delivery_trace(a)
                return diagnostic if diagnostic and (diagnostic.get('gate_refused') or diagnostic.get('receipt')) else None
            try:
                diagnostic=wait_for(terminal_result,'original browser delivery terminal trace or receipt',23,.25)
            except RuntimeError:
                diagnostic=browser_delivery_trace(a) or {}
            record('p125h47qnudws-real-browser-postboot-retry-admission-delivery-terminal-trace',diagnostic)
            delivery=diagnostic.get('receipt')
            print('CQ_P125H47QNUDWS_REAL_BROWSER_SHOULD_STOP_DESKTOP',flush=True)
            read_host_confirmation('UI_STOPPED',90)
            assert a.api('GET','/execution-protection/desktop')['state']=='idle'
            def reclaimed():
                current=rows()
                original,=[row for kind,row in current if kind=='domain' and row['domain_id']==first['domain_id']]
                return original['state']=='stopped' and not any(
                    kind=='commitment' and row['commitment_id']==original['commitment_id']
                    or kind=='work_slot' and (row.get('lease') or {}).get('domain_id')==first['domain_id']
                    for kind,row in current)
            wait_for(reclaimed,'original desktop reservation and work slot returned',45,.35)
            wait_for(lambda:not any(still_running(*item) for item in browser_generations),
                     'original browser and its renderers exit on human stop',14,.35)
            was_released(work, rows(), None)
            print('CQ_P125H47QNUDWS_LIVE_BROWSER_PROCESSES_AND_LEASE_RETURNED',flush=True)
            git_result=git_call.result(timeout=32)
            assert git_result['git_verified'] and git_result['matching_logs']==1
            neighbor_receipt=wait_for(lambda:receipt(b,git_result['marker'],[neighbor_gate.commit]),
                                      'neighbor real Git durable Admin receipt',30,.35)
            print('CQ_P125H47QNUDWS_NEIGHBOR_DURABLE_GIT',json.dumps(neighbor_receipt),flush=True)
            try:
                reported=page_call.result(timeout=61)['delivered']
            except RuntimeError:
                reported=False
            assert durable_browser_receipt(a)==delivery
            record('p125h47qnudws-real-browser-postboot-retry-admission-stop-desktop-tool-facts',{
                **state, 'page_delivery_receipt': delivery,
                'neighbor_git_verified': True, 'real_original_browser_exit': True,
            })
            print('CQ_P125H47QNUDWS_LIVE_STOP_TASK_DELIVERY_OBSERVATION',json.dumps({'delivery_confirmed':bool(delivery)}),flush=True)
    finally:
        viewer_interacting.set()
        neighbor_gate.release()
        a.reply = original
    record('p125h47qnudws-real-browser-postboot-retry-admission-stop-desktop-native-and-neighbor', {
        'core': RELEASE_ID, 'source': SOURCE, 'actual_local_page': True, 'package_executable': True,
        'outer_cgroup_and_chromium_inner_sandbox': True, 'actual_renderer_user_and_pid_namespace': True,
        'both_instance_boundaries': True, 'original_browser_still_live': True, 'neighbor_actual_git': True,
        'workspace_private_cache': True, 'local_http_fixture': True,
        'kernel_limits': limits, 'boot': launch['boot'],
    })
    return work


def still_running(pid,start):
    try:
        return generation(Path('/proc',str(pid)))[2]==start
    except (FileNotFoundError,ProcessLookupError):
        return False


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


def durable_browser_receipt(fixture):
    root=fixture.data/'agent/traces/traces-v4'
    journal=fixture.data/'admin/chat-delivery-journal'
    if not root.is_dir() or not journal.is_dir():return None
    assert root.resolve(strict=True)==root and journal.resolve(strict=True)==journal
    marker=('cq-batch-a-p125h47qnudws-real-desktop-postboot-retry-admission-stop.txt').encode()
    ordered=sorted(root.glob('2026-12-*/*.jsonl'),key=lambda item:item.stat().st_mtime_ns,reverse=True)[:16]
    for leaf in ordered:
        if not leaf.is_file() or leaf.is_symlink() or leaf.stat().st_size>2*1024**2:continue
        data=leaf.read_bytes()
        if marker not in data:continue
        spans={}
        try:
            for line in data.splitlines():
                row=json.loads(line)
                if row['type']=='span_upsert':spans[row['span']['span_id']]=row['span']
                if row['type']=='span_patch' and row['span_id'] in spans:spans[row['span_id']].update(row['patch'])
        except json.JSONDecodeError:
            continue
        current={row['details']['name']:row['details'] for row in spans.values() if row['type']=='tool_call'
                 and row.get('status')=='completed' and row.get('details',{}).get('is_error') is False}
        opened=current.get('mcp__scrapling__open_session',{})
        fetch=current.get('mcp__scrapling__session_fetch',{})
        send=current.get('send_message',{})
        if 'cq_p125h47qnudws_viewer_postboot_retry_admission_stop' not in str(opened.get('output_summary','')) or 'Crabot-P125H47QNUDWS-managed-Chromium-local-page' not in str(fetch.get('output_summary','')):
            continue
        values=set(re.findall(r'"platform_message_id"\s*:\s*"([a-zA-Z0-9_.:-]{8,128})"',str(send.get('output_summary',''))))
        if len(values)!=1:continue
        matches=[]
        for file in sorted(journal.glob('*.json'),key=lambda path:path.stat().st_mtime_ns,reverse=True)[:40]:
            if not file.is_file() or file.is_symlink() or file.stat().st_size>262144:continue
            row=json.loads(file.read_bytes())
            if row.get('platform_message_id') in values and (row.get('phase') or row.get('status') or row.get('state'))=='committed':
                matches.append(file)
        if len(matches)==1:
            return {'trace':leaf.stem,'successfullyReadPage':True,'startedOriginalBrowser':True,'committedSameAdminReceipt':True}
    return None


def browser_delivery_trace(fixture):
    root=fixture.data/'agent/traces/traces-v4'
    marker=b'cq-batch-a-p125h47qnudws-real-desktop-postboot-retry-admission-stop.txt'
    for leaf in sorted(root.glob('2026-12-*/*.jsonl'),key=lambda item:item.stat().st_mtime_ns,reverse=True)[:16]:
        if not leaf.is_file() or leaf.is_symlink() or leaf.stat().st_size>2*1024**2:continue
        data=leaf.read_bytes()
        if marker not in data:continue
        spans={}
        try:
            for line in data.splitlines():
                row=json.loads(line)
                if row['type']=='span_upsert':
                    spans[row['span']['span_id']]=row['span']
                elif row['type']=='span_patch' and row['span_id'] in spans:
                    spans[row['span_id']].update(row['patch'])
        except json.JSONDecodeError:
            continue
        selected={}
        for span in spans.values():
            if span.get('type')!='tool_call':continue
            details=span.get('details',{})
            name=details.get('name')
            if name not in {'send_message','mcp__scrapling__session_fetch','mcp__scrapling__open_session'}:continue
            summary=str(details.get('output_summary',''))
            selected[name]={'status':span.get('status'),'is_error':details.get('is_error'),
                            'started_at':span.get('started_at'),'ended_at':span.get('ended_at'),
                            'gate_refused':'tool was not executed' in summary,
                            'error_code':details.get('error_code') if details.get('error_code') in
                            {'SERVICE_UNAVAILABLE','CAPACITY_WAIT','NOT_READY','STALE_INSTANCE','OUTCOME_UNKNOWN'} else None}
        if 'send_message' in selected:
            return {'trace':leaf.stem, 'events':selected,
                    'gate_refused':selected['send_message']['gate_refused'],
                    'receipt':durable_browser_receipt(fixture)}
    return None


def read_host_confirmation(expected,timeout):
    import sys
    assert select.select([sys.stdin],[],[],timeout)[0], 'Host browser test did not confirm the visible action'
    assert sys.stdin.readline(64).strip()==expected


POINTER = '"""Read the pointer of this test\'s authorized disposable display."""\nimport ctypes\n\nX11 = ctypes.CDLL("libX11.so.6")\nX11.XOpenDisplay.argtypes = [ctypes.c_char_p]\nX11.XOpenDisplay.restype = ctypes.c_void_p\nX11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]\nX11.XDefaultRootWindow.restype = ctypes.c_ulong\nX11.XCloseDisplay.argtypes = [ctypes.c_void_p]\npointer = ctypes.POINTER\nX11.XQueryPointer.argtypes = [ctypes.c_void_p, ctypes.c_ulong, pointer(ctypes.c_ulong), pointer(ctypes.c_ulong),\n                             pointer(ctypes.c_int), pointer(ctypes.c_int), pointer(ctypes.c_int), pointer(ctypes.c_int),\n                             pointer(ctypes.c_uint)]\n\ndef pointer():\n    display = X11.XOpenDisplay(b":99")\n    assert display\n    try:\n        root, child = ctypes.c_ulong(), ctypes.c_ulong()\n        x, y, local_x, local_y = (ctypes.c_int() for _ in range(4))\n        mask = ctypes.c_uint()\n        assert X11.XQueryPointer(display, X11.XDefaultRootWindow(display), ctypes.byref(root), ctypes.byref(child),\n                                 ctypes.byref(x), ctypes.byref(y), ctypes.byref(local_x), ctypes.byref(local_y),\n                                 ctypes.byref(mask))\n        return x.value, y.value, mask.value\n    finally:\n        X11.XCloseDisplay(display)\n\nimport os\nfrom pathlib import Path\nowner,=Path(\'/tmp\').glob(\'crabot-display-*/Xauthority\')\nassert owner.is_file() and not owner.is_symlink() and owner.lstat().st_uid==os.geteuid()\nos.environ[\'XAUTHORITY\']=str(owner)\nprint(*pointer())\n'


def verify_real_browser_view(a,b,domain,interacting):
    assert wait_for(lambda:a.api('GET','/execution-protection/desktop')['state']=='ready',
                    'original viewer ready from official Admin',15)
    assert b.api('GET','/execution-protection/desktop')['state']=='idle'
    origin = f'http://127.0.0.1:{b.api_port}'
    own_ticket = urllib.request.Request(origin+'/api/execution-protection/desktop/ticket', method='POST',
        headers={'Authorization':'Bearer '+b.token, 'Origin':origin,'Content-Length':'0'})
    try:
        with b.opener.open(own_ticket, timeout=6):
            raise AssertionError('A ticket was issued for a fixture with no desktop')
    except urllib.error.HTTPError as error:
        assert error.code == 409 and json.loads(error.read(1024)) == {'error':'NOT_READY'}
    assert exact_domain(rows(),a.owner_id)['domain_id']==domain['domain_id']
    gid=pwd.getpwnam(a.name).pw_gid
    prefix=DOCKER+['exec','--user',str(a.uid)+':'+str(gid),'sandbox-'+domain['sandbox_id']]

    def pointer():
        value=subprocess.check_output(prefix+['/usr/bin/python3','-I','-B','-c',POINTER],text=True,timeout=4)
        x,y,mask=map(int,value.split())
        return x,y,mask

    target=(137,169)
    def at_target(state):
        return abs(state[0]-target[0])<=3 and abs(state[1]-target[1])<=3

    initial=pointer()
    assert not at_target(initial) and initial[2]&256==0
    print('CQ_P125H47QNUDWS_REAL_BROWSER_VIEW_CAN_TEST',flush=True)
    read_host_confirmation('POINTER_DOWN',22)
    pressed=wait_for(lambda: (value if at_target(value) and value[2]&256 else None)
                     if (value:=pointer()) else None,'viewer pointer and Button1 press in original X11',7,.25)
    print('CQ_P125H47QNUDWS_REAL_BROWSER_X11_PRESS_CONFIRMED',flush=True)
    read_host_confirmation('POINTER_UP',7)
    released=wait_for(lambda: (value if at_target(value) and not value[2]&256 else None)
                      if (value:=pointer()) else None,'viewer Button1 release in original X11',7,.25)
    print('CQ_P125H47QNUDWS_REAL_BROWSER_X11_RELEASE_CONFIRMED',flush=True)
    read_host_confirmation('VIEWER_INTERACTING', 10)
    interacting.set()
    read_host_confirmation('VIEWER_MOVED', 10)
    last=wait_for(lambda: (value if abs(value[0]-297)<=3 and abs(value[1]-289)<=3 else None)
                  if (value:=pointer()) else None,'final viewer motion reaches original display',10,.25)
    return {'domain_id':domain['domain_id'],'authenticated_browser_page_observation':True,
            'x11_pointer_after_motion':last,'x11_pointer_before':initial,'x11_pointer_pressed':pressed,'x11_pointer_released':released,
            'unrelated_instance_own_desktop_remains_idle':True,'no_desktop_viewer_ticket_for_neighbor':True}


guard()
assert all(item['phase']=='running' for item in current_cores(rows()).values())
zero_work(rows())
a,b=CataloguedFixture(A),CataloguedFixture(B)
try:
    sign_in(a);sign_in(b)
    assert a.api('GET','/execution-protection/desktop')['state']=='pending'
    assert b.api('GET','/execution-protection/desktop')['state']=='idle'
    old_work = protected_browser_call(a,b)
    gate = GitReadGate(a, 15012)
    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        successor = pool.submit(a.request, 'p125h47qnudws-desktop-then-git', True, None, [(gate.repo,gate.commit)])
        try:
            wait_for(gate.arrived, 'same owner real Git reached its fixture',45,.3)
            actual = work_proof(rows(), a)
            assert read_git_processes(actual) and old_work[2]['baseline_id']==actual[2]['baseline_id']
            was_released(old_work,rows(),actual)
        finally:
            gate.release()
        done = successor.result(timeout=64)
        assert done['git_verified'] and done['matching_logs']==1
    wait_for(lambda:receipt(a,done['marker'],[gate.commit]),'same owner Git durable Admin receipt',28,.35)
    def cleared():
        state=rows()
        return not domains_active(state) and not any(
            kind=='commitment' or kind=='work_slot' and item.get('lease') for kind,item in state)
    wait_for(cleared,'successor Git and all remaining test work is reclaimed',80,.4)
    was_released(actual,rows(),None)
    record('p125h47qnudws-real-browser-postboot-retry-admission-stop-managed-desktop-closure',{
          'seal':RELEASE_ID,'workspace_owner_and_limits_verified':True,'active_work_released':True,
          'ordinary_web_close_and_stop':True,'live_browser_tree_reclaimed':True,'real_neighbor_git':True,'new_same_owner_git_verified':True,'same_work_slot_reused':True})
    print('CQ_P125H47QNUDWS_REAL_BROWSER_DESKTOP_WORKLOAD_PASSED',flush=True)
finally:
    a.close();b.close()

fact_names=[CASE['tag']+'-'+suffix for suffix in [
    'real-browser-postboot-retry-admission-stop-owner-view',
    'real-browser-postboot-retry-admission-stop-desktop-tool-facts',
    'real-browser-postboot-retry-admission-stop-desktop-native-and-neighbor',
    'real-browser-postboot-retry-admission-stop-managed-desktop-closure']]
facts={n:json.loads((LAB/(n+'.json')).read_text())for n in fact_names}
zero_work(rows())
assert not inventory()
save('desktop-native-completed',{'source':EXPECTED_COMMIT,'seal':SEAL,'boot':launch['boot'],
    'facts':facts,'work_resources_returned':True,'both_original_core_generations':current_cores(rows())})
