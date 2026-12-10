helpers=(HERE/'warm-helpers.py').read_bytes();assert hashlib.sha256(helpers).hexdigest()==CASE['warm_helpers_sha256']
# The original fault helpers have their own status(fixture). Keep their globals
# separate from the ordinary baseline's status() and receipt functions.
helper_scope=dict(globals());exec(compile(helpers,str(HERE/'warm-helpers.py'),'exec'),helper_scope)
h=types.SimpleNamespace(**helper_scope)
wait_for(h.boot_ready,'normal protected boot before the warm-server test',240,1)
h.validate_work_empty()
assert h.protected_status().returncode==0
before=h.selected_units()
assert before[h.BOOT]['ActiveState']=='active'and before[h.BOOT]['SubState']=='exited'
selected=Path('/opt/crabot/releases')/SEAL
probe=selected/'scripts/execution-server-ready.mjs'
node=selected/'.product-runtime/node/bin/node'
def management(pid,window):
    result=subprocess.run(['/usr/bin/nsenter','--net=/proc/'+str(pid)+'/ns/net','--',str(node),str(probe),str(pid),str(window)],
        capture_output=True,timeout=window/1000+15)
    assert len(result.stdout)+len(result.stderr)<=8192
    return result
def pause_current_node():
    def observed():
        value=h.unit(h.SERVER,'MainPID','InvocationID','ActiveState','SubState')
        pid=int(value['MainPID'])
        if pid<2 or value['ActiveState']!='active':return None
        try:executable=Path('/proc/'+str(pid)+'/exe').resolve(strict=True)
        except FileNotFoundError:return None
        return value if executable==node else None
    value=wait_for(observed,'exact sealed server Node prefix',5,.02)
    try:
        h.ctl('kill','--kill-whom=main','--signal=SIGSTOP',h.SERVER)
        assert h.unit(h.SERVER,'MainPID','InvocationID','ActiveState','SubState')==value
        assert Path('/proc/'+value['MainPID']+'/exe').resolve(strict=True)==node
    except BaseException:
        if h.unit(h.SERVER,'MainPID','InvocationID')=={k:value[k]for k in ['MainPID','InvocationID']}:
            h.ctl('kill','--kill-whom=main','--signal=SIGCONT',h.SERVER)
        raise
    return value
def resume_original(value):
    actual=h.unit(h.SERVER,'MainPID','InvocationID')
    assert actual=={k:value[k]for k in ['MainPID','InvocationID']}
    h.ctl('kill','--kill-whom=main','--signal=SIGCONT',h.SERVER)
def fixed_refusal_log(since):
    observed=subprocess.run(['/usr/bin/journalctl','--boot=0','--unit='+h.ROOT_CONTROL,'--no-pager','--output=json',
        '-n','120','--output-fields=MESSAGE,_PID,_UID,__MONOTONIC_TIMESTAMP'],capture_output=True,text=True,timeout=10)
    assert observed.returncode==0 and len(observed.stdout)<=262144
    matches=[]
    for line in observed.stdout.splitlines():
        if not line.startswith('{'):continue
        value=json.loads(line)
        if int(value.get('__MONOTONIC_TIMESTAMP','0'))<since:continue
        message=str(value.get('MESSAGE',''))
        if '管理连接被拒绝（ECONNREFUSED）'in message:
            assert '保留原账本和额度'in message and '不重放业务'in message
            matches.append({'pid':value.get('_PID'),'uid':value.get('_UID'),'message':message})
    return matches or None

a=CataloguedFixture(A)
executor=concurrent.futures.ThreadPoolExecutor(max_workers=1)
gate=None;pending=None;paused=None
try:
    h.login(a)
    assert h.status(a)['state']=='ready'
    gate=GitReadGate(a,21000000+secrets.randbelow(500000))
    pending=executor.submit(a.request,TAG+'-original-Git-before-fault',True,None,[(gate.repo,gate.commit)])
    wait_for(gate.arrived,'real original Git before native service failure',53,.2)
    old=work_proof(rows(),a);old_id=old[0]['domain_id']
    assert len(read_git_processes(old))==1 and h.phases()=={62178:'running',62179:'idle'}
    h.ctl('kill','--kill-whom=main','--signal=SIGKILL',h.SERVER)
    wait_for(lambda:h.unit(h.SERVER,'ActiveState')['ActiveState']=='failed','failed original server',15,.25)
    view=h.protected_status();assert view.returncode==1
    hint,=[line for line in view.stdout.splitlines()if '共享沙盒服务失败'in line]
    for text in ['启动命令返回不代表管理接口已就绪','连接被拒绝或结果未知','确认准备完成后再显式重试原实例的停止命令','保留原账本和额度，不重放业务']:
        assert text in hint
    unavailable=wait_for(lambda:h.status(a)if h.status(a)['state']=='not_ready'else None,'original Admin fail-closed state',23,.4)
    assert 'BACKEND_UNAVAILABLE'in unavailable['reason_codes']
    refused=h.refused_new_chat(a)
    assert any(k=='commitment'and v['commitment_id']==old[1]['commitment_id']for k,v in rows())
    save('connection-failure-injected',{'source':EXPECTED_COMMIT,'seal':SEAL,'boot':launch['boot'],
        'real_Git_before_fault':True,'new_chat_refused':refused,'original_charge_retained':True,'installed_CLI_hint':hint})
    h.ctl('start',h.SERVER,timeout=110)
    paused=pause_current_node()
    assert paused['InvocationID']!=before[h.SERVER]['InvocationID']
    absent=management(int(paused['MainPID']),500)
    assert absent.returncode!=0
    since=int(time.monotonic()*1000000)
    try:
        first=h.only_a('stop')
        with(HERE/'first-original-stop.log').open('x')as log:log.write(first.stdout+first.stderr)
        assert first.returncode!=0 and '结果尚未确认'in first.stderr
        wait_for(lambda:h.idle()and h.unsettled(),'Core exited while original work remains charged',35,.45)
        retained=h.retained(old_id)
        assert retained[1]['commitment_id']==old[1]['commitment_id']and retained[2]['lease_id']==old[2]['lease']['lease_id']
        warning=wait_for(lambda:fixed_refusal_log(since),'fixed Root connection-refusal diagnostic',5,.2)
        save('connection-refusal-observed',{'source':EXPECTED_COMMIT,'seal':SEAL,'boot':launch['boot'],
            'domain_id':old_id,'same_fixed_Node_main_pid':paused['MainPID'],'native_server_listener_missing':True,
            'only_original_server_temporarily_paused':True,'stop_returned_unknown':True,
            'both_Core_idle_original_charge_and_lease_retained':True,'actual_fixed_Root_diagnostic':warning})
    finally:
        resume_original(paused);paused=None
    actual_ready=management(int(h.unit(h.SERVER,'MainPID')['MainPID']),90000)
    assert actual_ready.returncode==0
    fresh=h.unit(h.SERVER,'MainPID','InvocationID','ActiveState','SubState')
    gate.release()
    try:pending.result(timeout=65)
    except(OSError,RuntimeError,TimeoutError):pass
    assert not a.job['git_verified']and not a.job['delivered']
    h.ctl('restart',h.ROOT_CONTROL,timeout=125)
    wait_for(h.unsettled,'new Root loaded exact original pending work',67,.6)
    after=h.selected_units()
    assert after[h.ROOT_CONTROL]['InvocationID']!=before[h.ROOT_CONTROL]['InvocationID']and after[h.SERVER]==fresh
    assert all(after[k]==before[k]for k in [h.BOOT,h.ENGINE,h.UPLINK])
    assert h.retained(old_id)==retained and h.idle()
    rejected=h.only_a('start','-d')
    assert rejected.returncode!=0 and '旧沙盒工作尚未收口'in rejected.stderr and h.retained(old_id)==retained
    second=h.only_a('stop')
    with(HERE/'second-original-stop.log').open('x')as log:log.write(second.stdout+second.stderr)
    assert second.returncode==0
    wait_for(h.all_work_returned,'original work verified exited and original quota returned',92,.55)
    was_released(old,rows(),None)
    assert h.protected_status().returncode==0 and h.idle()
    save('connection-original-work-returned',{'source':EXPECTED_COMMIT,'seal':SEAL,'boot':launch['boot'],
        'actual_fixed_authenticated_management_probe_passed':True,'original_work_retained_across_Root_replacement':True,
        'start_refused_until_original_exit_confirmed':True,'explicit_original_second_stop_exit':0,
        'original_domain_commitment_and_lease_returned':True,'no_old_business_replayed':True})
    executor.shutdown(wait=True);executor=None
    a.close();a=None
    started=h.only_a('start','-d');assert started.returncode==0
    baseline('connection-repair')
    was_released(old,rows(),None)
    save('connection-repaired',{'source':EXPECTED_COMMIT,'seal':SEAL,'boot':launch['boot'],
        'actual_fixed_connection_refusal_warning_and_CLI_guidance':True,'original_quota_preserved_until_verified_exit':True,
        'only_explicit_original_stop_after_actual_backend_readiness':True,'no_product_file_or_runtime_parameter_patched':True,
        'no_backend_observer_or_transport_mock':True,'administrator_batch_dual_instance_two_Git_rounds_and_delivery':True,
        'actual_limits_AppArmor_quota_and_slot_reuse':True,'final_Core_idle_work_zero':True})
finally:
    if paused is not None:resume_original(paused)
    if gate is not None:gate.release()
    if executor is not None:executor.shutdown(wait=True)
    if a is not None:a.close()
