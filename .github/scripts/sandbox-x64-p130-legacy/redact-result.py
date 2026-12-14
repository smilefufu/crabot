#!/usr/bin/env python3
"""Compare both serial witnesses and the KVM host record; publish a credential-free receipt."""
import argparse
import hashlib
import json
import re
from pathlib import Path

MAX_SERIAL = 16 * 1024**2
STEPS = [('fixed-inputs','published-legacy-installed','old-registered-pair','before-reboot'),
         ('original-conversion-resumed','converted-selection','converted-real-git','converted-work-reuse','complete')]
FAILURES = {'preflight','prepare_qualified_candidate','install_exact_published_old_release','old_instances_and_local_passwords',
            'official_conversion_installer_prompt','official_conversion_after_confirmation','explicit_original_boot_continue_denied','new_boot_original_job_continue',
            'two_imported_owners_real_git_and_reuse'}
CLUES = {'missing_shared_node','missing_shared_uv','old_python_dependencies','tls','network_dns','network_timeout',
         'network_http_403','network_http_404','disk_full','uv_versions','integrity','released_asset_check',
         'applying_old_payload','legacy_memory_setup','legacy_registration','candidate_install_entered','legacy_code_verified',
         'old_pair_observed','confirmation_offered','interactive_terminal_required','legacy_code_unsupported','candidate_identity',
         'legacy_command','unknown_owner_effect','legacy_ipc','legacy_directory','legacy_runtime','legacy_hints','legacy_plan',
         'legacy_owner','platform_preflight','platform_namespace','platform_reserve','path_denied','missing_input'}
SOURCE='6c2cea5028000d4f2ed288dadd1219d4516b230f'
SEAL='93f4478ccc9e841f25f98bbd8aa6f5a3e7c98467826f499e9026704dad701948'
NEW_SHA='9bded24eb533df7f292841ebd141d718e22848d6fefc6b823d49fae03e011b89'
OLD_SHA='83ab7af5d1fc3a69d1d015c4503b53df988fbb03086d4b64aad4454c1882bfe9'
OLD_SIZE=394850412
UUID = r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
def require(condition,label):
    if not condition: raise ValueError(label)

def matches(value, pattern):
    return isinstance(value,str) and re.fullmatch(pattern,value) is not None

def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()

def safe_failure(value):
    done={'step':value['step'] if value.get('step') in FAILURES else 'unknown'}
    for key in ('type','job_phase','job_stage'):
        if matches(value.get(key),r'[a-zA-Z_][A-Za-z0-9_]{0,79}'): done[key]=value[key]
    if matches(value.get('code'),r'CRABOT_[A-Z0-9_]{1,75}'):done['code']=value['code']
    for key in ('installed_candidate_selected','maintenance_record_present'):
        if type(value.get(key)) is bool: done[key]=value[key]
    owners=value.get('owner_checks')
    if isinstance(owners,dict):
        keys=('account_identity','directory_owner','directory_write_protected','manifest_owner','manifest_write_protected',
              'manifest_single_regular','manifest_bounded','manifest_binding')
        done['owner_checks']={name:{k:owners[name][k] for k in keys if type(owners[name].get(k)) is bool}
                              for name in ('cqp100-a','cqp100-b') if isinstance(owners.get(name),dict)}
    probe=value.get('owner_probe')
    if isinstance(probe,dict):
        allowed=('shared_fingerprint','manifest','account','runtime','observed_running','observed_stopped','other_original_state','unavailable')
        done['owner_probe']={name:probe[name] for name in ('cqp100-a','cqp100-b') if probe.get(name) in allowed}
    snapshot=value.get('snapshot_diagnostic')
    if done['step']=='new_boot_original_job_continue' and isinstance(snapshot,dict):
        projection={}
        for key,allowed in {
            'owner':('cqp100-a','cqp100-b'),'log':('absent','unavailable','qualified'),
            'cause':('authority','root_lock','target_binding','target_integrity','unclassified_helper_error','other'),
            'owner_cause':('old_module_receipts','backup_requires_stop','backup_scope','legacy_python_check',
                           'legacy_python_rebuild','candidate_integrity','path_denied','missing_file','disk_full','sqlite_busy')
        }.items():
            if snapshot.get(key) in allowed:projection[key]=snapshot[key]
        for key in ('dispatched','received'):
            flags=snapshot.get(key)
            if isinstance(flags,list) and len(flags)==2 and all(type(v) is bool for v in flags):projection[key]=flags
        if type(snapshot.get('line')) is int and 62<=snapshot['line']<=170:projection['line']=snapshot['line']
        done['snapshot_diagnostic']=projection
    if value.get('terminal_ending') in ('pty_eio','eof','process_exit'):
        done['terminal_ending']=value['terminal_ending']
    if type(value.get('exit')) is int and -255 <= value['exit'] <= 255: done['exit']=value['exit']
    if isinstance(value.get('clues'),list): done['clues']=sorted(CLUES.intersection(value['clues']))
    return done

def serial_records(file):
    require(not file.is_symlink() and file.is_file() and file.stat().st_size<=MAX_SERIAL,'unexpected_serial')
    data=file.read_bytes()
    markers=[]
    for line in data.splitlines():
        m=re.search(rb'\b(CRABOT_X64_PHASE|CRABOT_X64_FAILED) (\{.*\})\s*$',line)
        if m:
            require(len(m[2])<2*1024**2,'unbounded_serial_record')
            markers.append({'tag':m[1].decode(),'value':json.loads(m[2])})
    return hashlib.sha256(data).hexdigest(),markers,data

def upgrade(facts):
    fixed,old=facts['fixed-inputs'],facts['published-legacy-installed']
    require((fixed['source'],fixed['seal'],fixed['candidate_sha256'],fixed['legacy_archive_sha256'])
            ==(SOURCE,SEAL,NEW_SHA,OLD_SHA),'input_identity')
    require(old['actual_download_sha256']==OLD_SHA and old['actual_download_bytes']==OLD_SIZE and
            old['normal_public_command'] is True,'historical_installer_accepted_input')
    a,b='cqp100-a','cqp100-b'
    before,after=facts['before-reboot'],facts['original-conversion-resumed']
    for key,pattern in [('job_id',UUID),('source_fence_id',UUID),('same_boot_attempt',UUID),
                        ('plan_digest','[a-f0-9]{64}'),('machine_id','[a-f0-9]{32}')]:
        require(matches(before[key],pattern) and before[key]==after[key],'original_job_fence_or_machine')
    require(matches(before['boot_id'],UUID) and matches(after['new_boot'],UUID) and
            after['original_boot']==before['boot_id'] and before['boot_id']!=after['new_boot'] and
            matches(after['new_boot_attempt'],UUID) and after['new_boot_attempt']!=before['same_boot_attempt'],
            'distinct_boot_and_recovery')
    require(before['code']=='CRABOT_SYSTEM_LEGACY_REBOOT_REQUIRED' and before['same_boot_no_data_changes'] is True
            and before['original_old_stops_verified'] is True and after['original_job_completed'] is True,'same_boot_gate')
    old_pair=facts['old-registered-pair']
    selection=facts['converted-selection']
    require(old_pair['bindings']==before['bindings']==after['original_bindings'] and
            {n:v['uid'] for n,v in old_pair['bindings'].items()}=={a:62178,b:62179},'original_account_bindings')
    require(all(item['running']==[a] and item['stopped']==[b] for item in (old_pair,after,selection)) and
            selection['imported_autostart_values']==[False,False],'changed_running_selection')
    return {'original_boot':before['boot_id'],'new_boot':after['new_boot'],'machine_id_sha256':sha(before['machine_id']),
            'job_id':before['job_id'],'plan_sha256':before['plan_digest'],'source_fence_id':before['source_fence_id'],
            'same_boot_rejected_attempt':before['same_boot_attempt'],'new_boot_completed_attempt':after['new_boot_attempt'],
            'same_boot_error':before['code'],'original_uids_retained':[62178,62179],
            'restored_running_uids':[62178],'preserved_stopped_uids':[62179]}

def terminal_deliveries(facts):
    projected=[]
    slots=[]
    domains=[]
    for number,key in enumerate(('converted-real-git','converted-work-reuse'),1):
        row=facts[key]
        require(row['online_work_zero'] is True and
                all(len(row[k])==2 for k in ('deliveries','actual_concurrent_git','independent_committed_deliveries')),
                'two_live_git_receipts')
        slots.append({item['slot'] for item in row['actual_concurrent_git']})
        for uid,actual,original,fold in zip([62178,62179],row['actual_concurrent_git'],row['deliveries'],row['independent_committed_deliveries']):
            require(actual['pid']>1 and actual['apparmor'].endswith('(enforce)') and
                    set(actual['roles'])=={'work','auxiliary'},'kernel_git_domain')
            domains.append(actual['domain'])
            require(original['durable_admin_receipt'] is True and original['trace']==fold['trace_id']
                    and fold['installed_TraceLog_foldFile'] is True and fold['journal_state']=='committed'
                    and matches(fold['trace_sha256'],r'[a-f0-9]{64}') and matches(fold['journal_sha256'],r'[a-f0-9]{64}')
                    and matches(fold['commit'],r'[a-f0-9]{7,40}') and original['commits'],'committed_trace_and_journal')
            projected.append({'round':number,'uid':uid,'git_commit':fold['commit'],'trace_id_sha256':sha(fold['trace_id']),
                              'trace_sha256':fold['trace_sha256'],'journal_sha256':fold['journal_sha256'],'journal_state':'committed'})
    require(all(len({p[k] for p in projected})==4 for k in ('trace_id_sha256','trace_sha256','journal_sha256','git_commit'))
            and len(set(domains))==4 and len(slots[0])==2 and slots[0]==slots[1] and
            facts['converted-work-reuse']['same_slot_new_lease'] is True,'four_distinct_terminal_deliveries_and_slot_reuse')
    return projected

def project(stage):
    public={'boots':[],'terminal_success':False,'old_external_worker':'not_exercised'}
    records=[]
    try:
        for index,names in enumerate(STEPS,1):
            file=stage/f'boot-{index}.log'
            if not file.exists(): continue
            sum_,markers,raw=serial_records(file)
            current=[m['value']['name'] for m in markers if m['tag']=='CRABOT_X64_PHASE' and m['value'].get('success') is True]
            failures=[safe_failure(m['value']) for m in markers if m['tag']=='CRABOT_X64_FAILED']
            expected_end=any(t in raw for t in ([b'Restarting system',b'reboot: Restarting'] if index==1
                                                else [b'Power down',b'Powering off']))
            public['boots'].append({'number':index,'serial_sha256':sum_,'phases':[x for x in current if x in names],
                                    'failures':failures,'observed_kernel_shutdown':expected_end})
            records.extend(m for m in markers if m['tag']=='CRABOT_X64_PHASE')
        complete=stage/'result.json'
        if len(public['boots'])!=2 or not complete.is_file():
            public['verification']='missing_host_completion'
            return public
        require(not complete.is_symlink() and complete.stat().st_size<4*1024**2,'host_receipt_shape')
        host=json.loads(complete.read_bytes())
        require(all(not b['failures'] and b['observed_kernel_shutdown'] and tuple(b['phases'])==names
                    for b,names in zip(public['boots'],STEPS)),'serial_phase_or_shutdown_order')
        require(host['normal_guest_final_shutdown'] is True and host['acceleration']=='kvm' and
                host['guest_architecture']=='x86_64' and (host['source'],host['seal'],host['package_sha256'])==(SOURCE,SEAL,NEW_SHA)
                and records==[m for m in host['phases'] if m['tag']=='CRABOT_X64_PHASE'],'serial_host_identity')
        facts={m['value']['name']:m['value']['facts'] for m in records}
        public['conversion']=upgrade(facts)
        public['committed_git_deliveries']=terminal_deliveries(facts)
        done=facts['complete']
        require(done['real_managed_old_external_worker']=='not_exercised' and done['final_original_leases_returned'] is True
                and done['model_is_local_fixture'] is True,'final_scope')
        public.update(terminal_success=True,verification='complete',fixed_old_sha256=OLD_SHA,source=SOURCE,
                      seal=SEAL,package_sha256=NEW_SHA,work_quota_returned=True,model_is_local_fixture=True)
    except (OSError,ValueError,KeyError,TypeError,IndexError) as exc:
        # Only emit fixed condition labels, never a guest-provided JSON value, line or command.
        public['verification']=str(exc) if type(exc) is ValueError and matches(str(exc),r'[a-z_]{1,80}') else 'invalid_receipt'
    return public
if __name__=='__main__':
    args=argparse.ArgumentParser()
    args.add_argument('stage',type=Path)
    args.add_argument('output',type=Path)
    args.add_argument('--require-success',action='store_true')
    cfg=args.parse_args()
    report=project(cfg.stage)
    with cfg.output.open('x') as output:
        json.dump(report,output,indent=2)
        output.write('\n')
    if cfg.require_success and not report['terminal_success']:raise SystemExit(1)
