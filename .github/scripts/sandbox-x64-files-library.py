"""Original qualified file collaboration function; bound to the current fixed guest.

No scheduled/recovery runner or alternate task source is used.
"""
def qualify_worker_files(a, b):
    prior_domain_ids={v['domain_id']for k,v in rows()if k=='domain'}
    original_reply = a.reply
    marker = 'P125F264O6KOC-FILE-HANDOFF'
    filename = 'p125f264o6koc-本人可读.txt'
    initial = '交付前 /workspace/原文\n'
    human_text = '人类补充\n'
    state = {'called': [], 'verified': [], 'spawned': False, 'finished': False, 'delivered': False}
    edited_by_human = threading.Event()
    calls = [
        ('Write', {'file_path': filename, 'content': initial}, lambda value: filename in value and 'Successfully wrote' in value),
        ('Read', {'file_path': filename}, lambda value: '交付前 /workspace/原文' in value and '人类补充' in value),
        ('Edit', {'file_path': filename, 'old_string': '交付前', 'new_string': '交付完成'}, lambda value: 'replaced 1 occurrence' in value),
        ('Glob', {'pattern': filename}, lambda value: filename in value),
        ('Grep', {'pattern': '交付完成', 'output_mode': 'content'}, lambda value: filename in value and '交付完成 /workspace/原文' in value),
    ]

    def model_response(request):
        messages = request.get('messages', [])
        names = {row.get('function', {}).get('name') for row in request.get('tools', [])}
        payload = json.dumps(messages, ensure_ascii=False)
        history = {row.get('tool_call_id'): str(row.get('content', '')) for row in messages if row.get('role') == 'tool'}
        offer = None
        plain = ''
        if not names and 'verdict' in payload and 'issues' in payload:
            plain = '{"verdict":"allow","issues":[]}'
        elif 'Write' in names and 'finish_task' in names and marker in payload:
            for name, arguments, qualifies in calls:
                call = 'cq_p62_file_' + name.lower()
                if call in history:
                    if not qualifies(history[call]):
                        state['failure'] = name
                        print('CQ_P102_FILE_TOOL_FAILED', name, history[call].splitlines()[-1][:155], flush=True)
                        break
                    if name not in state['verified']:
                        state['verified'].append(name)
                    if name == 'Write' and not edited_by_human.wait(25):
                        state['failure'] = 'human-file-receipt'
                        break
                    continue
                if name not in names:
                    state['failure'] = 'missing-' + name
                    break
                if name not in state['called']:
                    state['called'].append(name)
                    offer = (call, name, arguments)
                break
            else:
                if not state['finished']:
                    state['finished'] = True
                    offer = ('cq_p62_file_finish', 'finish_task', {
                        'outcome': 'completed', 'summary': '原任务目录的五个文件工具都已验证。',
                    })
            if state.get('failure'):
                offer = ('cq_p62_file_failed', 'finish_task', {'outcome':'failed', 'summary':'合成文件测试未完成。'})
        elif 'spawn_worker' in names and marker in payload and not state['spawned']:
            state['spawned'] = True
            offer = ('cq_p62_file_worker', 'spawn_worker', {'impl': 'builtin', 'title': '验证原工作区的文件工具',
                'prompt': marker + ' 依次用 Write、Read、Edit、Glob、Grep 核对本人任务目录中的合成文件，再结束任务。'})
        elif state['finished'] and 'send_message' in names:
            if 'cq_p62_file_deliver' in history:
                state['delivery_id'] = object_with(history['cq_p62_file_deliver'], 'platform_message_id').get('platform_message_id')
                state['delivered'] = bool(state['delivery_id'])
            elif not state.get('shipping'):
                state['shipping'] = True
                offer = ('cq_p62_file_deliver', 'send_message', {'channel_id': 'admin-web', 'session_id': 'admin-chat',
                    'content': 'P62 受管文件已写入原任务目录。', 'content_type': 'text', 'post_send_action': 'none'})
        else:
            return original_reply(request)
        delta = {'role': 'assistant', 'content': plain}
        stop = 'stop'
        if offer:
            call_id, name, arguments = offer
            delta = {'role': 'assistant', 'tool_calls': [{'index': 0, 'id': call_id, 'type': 'function',
                'function': {'name': name, 'arguments': json.dumps(arguments, ensure_ascii=False)}}]}
            stop = 'tool_calls'
        common = {'id': 'chatcmpl-p62-' + uuid.uuid4().hex, 'object': 'chat.completion.chunk',
                  'created': int(time.time()), 'model': MODEL}
        return [{**common, 'choices': [{'index': 0, 'delta': item, 'finish_reason': end}]}
                for item, end in ((delta, None), ({}, stop))]

    def progress():
        if state.get('failure'):
            raise AssertionError('Real file tool failed: ' + state['failure'])
        return state['finished'] and len(state['verified']) == len(calls)

    def find_file():
        progress()
        visible = list((a.work / 'tasks').glob('w-*/' + filename))
        assert len(visible) <= 1
        return visible[0] if visible and 'Write' in state['verified'] else None

    a.reply = model_response
    try:
        boundary = 'cq-file-' + uuid.uuid4().hex
        values = [('request_id', str(uuid.uuid4())), ('text', marker + ' 请派 Worker 验证原任务目录的五个文件操作。')]
        body = ''.join(f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'
                       for key, value in values) + f'--{boundary}--\r\n'
        gate = threading.Event()
        try:
            with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                git = pool.submit(b.request, CASE['tag']+'-git-beside-real-file', True, gate)
                a.api('POST', '/chat/messages', body.encode(), 'multipart/form-data; boundary=' + boundary)
                before = wait_for(lambda: exact_domain(rows(), a.owner_id), 'first real file workload occupies original cgroup', 65)
                assert before['execution_id'].startswith('builtin-file-')
                initial_domain = work_proof(rows(), a)
                if initial_domain[0]['domain_id'] != before['domain_id']:
                    raise AssertionError('First file domain changed before proof')
                gate.set()
                file = wait_for(find_file, 'Write returned original artifact', 50)
                assert re.fullmatch(r'w-[a-f0-9-]{36}', file.parent.name) and file.stat().st_uid == a.uid
                assert file.read_text() == initial
                proc = subprocess.run(['/usr/bin/sudo','-n','-H','-u',a.name,'--','/usr/bin/tee','-a',str(file)],
                    input=human_text.encode(), check=True, stdout=subprocess.DEVNULL, timeout=8)
                assert proc.returncode == 0 and file.read_text() == initial + human_text
                edited_by_human.set()
                assert git.result(timeout=55)['git_verified']
                wait_for(progress, 'five real file tool results', 105)
        finally:
            gate.set()
            edited_by_human.set()
        snapshot = rows()
        domains = [item for kind, item in snapshot if kind == 'domain'
                   and item['domain_id']not in prior_domain_ids and item['owner']['instance_id'] == a.owner_id and item['execution_id'].startswith('builtin-file-')]
        assert len(domains)==1 and domains[0]['domain_id']==before['domain_id'], 'file operations created extra domains'
        original=domains[0]
        def original_file_retired():
            current=rows()
            retired=next((item for kind,item in current if kind=='domain' and item['domain_id']==original['domain_id']),None)
            return retired and retired['state']=='stopped' and retired['stop_requested'] and not any(
                kind=='commitment' and item['commitment_id']==original['commitment_id']
                or kind=='work_slot' and item.get('lease') and item['lease']['domain_id']==original['domain_id']
                for kind,item in current)
        wait_for(original_file_retired,'original file domain returns its commitment and lease without administrator retry',45)
        file_leases=0
        assert file.read_text() == initial.replace('交付前','交付完成') + human_text
        assert file.stat().st_uid == a.uid
        assert file.parent.stat().st_mode&0o077==0
        owner_read=subprocess.run(['/usr/bin/sudo','-n','-H','-u',a.name,'--','/usr/bin/cat',str(file)],capture_output=True,timeout=8)
        assert owner_read.returncode==0 and owner_read.stdout.decode()==initial.replace('交付前','交付完成')+human_text
        denied=subprocess.run(['/usr/bin/sudo','-n','-H','-u',b.name,'--','/usr/bin/test','-r',str(file)],capture_output=True,timeout=8)
        assert denied.returncode==1 and not denied.stdout and not denied.stderr
        assert all(not Path('/proc',str(pid)).exists()and not group.exists()for pid,group,_ in initial_domain[3])
        wait_for(lambda:state['delivered'],'real Manager delivery result after the original file Worker finishes',40,.25)
        def file_delivery():
            for leaf in sorted((a.data/'admin/chat-delivery-journal').glob('*.json'),key=lambda p:p.stat().st_mtime_ns,reverse=True)[:40]:
                assert leaf.is_file()and not leaf.is_symlink()and leaf.stat().st_size<=262144
                item=json.loads(leaf.read_text())
                if item.get('platform_message_id')==state['delivery_id']and(item.get('phase')or item.get('state')or item.get('status'))=='committed':return True
            return False
        wait_for(file_delivery,'original committed Admin file-task delivery',20,.25)
        record(CASE['tag']+'-worker-files', {
            'core': RELEASE_ID, 'source': SOURCE, 'tools': state['verified'], 'original_uid_artifact': True,
            'owner_edit_seen_by_worker': True, 'original_file_retained': True, 'neighbor_git': True,
            'owner_can_read_original_path':True,'sibling_cannot_read':True,'durable_admin_delivery':True,
            'workspace_relative_file':str(file.relative_to(a.work)),'file_mode':oct(stat.S_IMODE(file.stat().st_mode)),'final_sha256':hashlib.sha256(owner_read.stdout).hexdigest(),
            'original_domain_processes_and_cgroups_gone':True,
            'five_operations_in_one_original_domain': True, 'file_domain': original['domain_id'],
            'file_slot': initial_domain[2]['baseline_id'], 'file_domains_stopped': len(domains), 'file_commitments_remaining': 0,
            'file_leases_pending_retirement': file_leases,
        })
        return initial_domain[2]['baseline_id']
    finally:
        a.reply = original_reply

# End of the original qualified collaboration function.
