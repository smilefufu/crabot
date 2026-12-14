#!/usr/bin/env python3
"""Portable negative/positive checks for legacy conversion receipt interpretation."""
import ast
import copy
import hashlib
import importlib.util
import json
import os
import sys
import subprocess
from unittest.mock import patch
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
def module(name, file):
    spec = importlib.util.spec_from_file_location(name, HERE / file)
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value
G = module('legacy_guest', 'sandbox-x64-legacy-guest.py')
P = module('legacy_seed', 'prepare-fixture.py')
R = module('legacy_redaction','redact-result.py')

class Acceptance(unittest.TestCase):
    def setUp(self):
        self.b = {n: {'uid':uid, 'port_offset': i*100, 'data_dir': '/home/'+n+'/.crabot/data-'+str(i*100)}
                  for i,(n,uid) in enumerate(G.ACCOUNTS.items(),1)}
        self.mid = 'f'*32
        self.old_boot = '80000000-0000-4000-8000-000000000001'
        self.new_boot = '80000000-0000-4000-8000-000000000002'
        job_id = '10000000-0000-4000-8000-000000000001'
        rows = []
        states = []
        for name in self.b:
            running = name == G.A
            entry = {'user': name, **self.b[name], 'autostart': False, 'enabled': True}
            obs = {'user':name, **self.b[name], 'runtime_state':'running' if running else 'stopped'}
            if running:
                obs.update(mm={'pid':11,'parent':10,'owner':str(entry['uid'])},controller={'pid':10,'owner':str(entry['uid'])},
                           data_binding='observed_running')
            rows.append({'entry':entry,'observation':obs})
            result = {'user':name,'stopped':True,'originally_running':running,'resume_required':running}
            if running:result['stop_dispatched'] = True
            states.append(result)
        self.job = {'phase':'interrupted','plan':{'id':job_id,'kind':'conversion','install_root':str(G.NEW),
                    'source':{'version':G.TAG,'installRoot':str(G.OLD)},'target':{'id':G.SEAL},'instances':rows},
                    'progress':{'phase':'interrupted','id':job_id,'results':states,'exit_code':1,
                    'error':{'code':'CRABOT_SYSTEM_LEGACY_REBOOT_REQUIRED'},'source_fence_id':'f',
                    'legacy_exit_boot_id':self.old_boot,'legacy_exit_machine_id':self.mid}}
        same = G.refused(self.job,self.b,self.mid,self.old_boot)
        self.before = {**same,'boot_id':self.old_boot,'machine_id':self.mid,'same_boot_attempt':'x'}
        self.done = copy.deepcopy(self.job)
        self.done.update(phase='completed',boot_id=self.new_boot,recovery={'id':'y','previous_attempt_id':'x','mode':'continue'})
        self.done['progress'].update(phase='completed',target_platform='ready',exit_code=0,recovery_mode='continue')
        for row in self.done['progress']['results']:
            row.update(snapshot={'test':True},migrated=True,registered=True,provisioned=True,
                       state='healthy' if row['user']==G.A else 'observed_stopped')
            if row['user']==G.A:row['started']=True
    def test_refusal_and_completion_from_same_original_plan(self):
        self.assertTrue(G.completed(self.done,self.before,self.b,self.mid,self.new_boot)['original_job_completed'])
    def test_early_work_cannot_claim_boot_barrier(self):
        for key in G.NO_DATA_WORK:
            job=copy.deepcopy(self.job)
            job['progress']['results'][0][key]=True
            with self.subTest(key=key),self.assertRaises(ValueError): G.refused(job,self.b,self.mid,self.old_boot)
    def test_stale_wrong_identity_cannot_establish_recovery(self):
        for machine,boot in [('b'*32,self.new_boot),(self.mid,self.old_boot)]:
            with self.subTest(boot=boot),self.assertRaises(ValueError): G.completed(self.done,self.before,self.b,machine,boot)
    def test_switched_account_or_workspace_rejected(self):
        for key,val in [('uid',64000),('data_dir','/var/other'),('port_offset',4800),('autostart',True)]:
            job=copy.deepcopy(self.job)
            job['plan']['instances'][0]['entry'][key]=val
            with self.subTest(key=key),self.assertRaises(ValueError): G.refused(job,self.b,self.mid,self.old_boot)
    def test_old_controller_and_mm_must_be_related(self):
        self.job['plan']['instances'][0]['observation']['mm']['parent']=99
        with self.assertRaises(ValueError): G.refused(self.job,self.b,self.mid,self.old_boot)
    def test_unrelated_recovery_execution_rejected(self):
        for key,val in [('mode','cancel'),('previous_attempt_id',None),('id','x')]:
            job=copy.deepcopy(self.done)
            job['recovery'][key]=val
            with self.subTest(key=key),self.assertRaises(ValueError):G.completed(job,self.before,self.b,self.mid,self.new_boot)
    def test_same_seal_changed_plan_rejected(self):
        self.done['plan']['source']['code_fingerprint']='other'
        with self.assertRaisesRegex(ValueError,'plan or fence'):G.completed(self.done,self.before,self.b,self.mid,self.new_boot)
    def test_neither_recovered_stopped_account_nor_missing_protection_is_accepted(self):
        self.done['progress']['results'][1]['start_dispatched']=True
        with self.assertRaises(ValueError):G.completed(self.done,self.before,self.b,self.mid,self.new_boot)
        self.done['progress']['results'][1].pop('start_dispatched')
        self.done['progress']['target_platform']='pending'
        with self.assertRaises(ValueError):G.completed(self.done,self.before,self.b,self.mid,self.new_boot)
    def test_projection_never_exports_raw_command_line_or_credentials(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp)
            secret='example-sensitive-fixture-value'
            rows=[b'private stdout '+secret.encode(), b'CRABOT_X64_FAILED '+json.dumps(
                  {'step':'old_instances_and_local_passwords','type':'ValueError','job_stage':'target_recovery_observing',
                   'condition':secret,'args':[secret],'trace':'/home/'+secret}).encode()]
            (base/'boot-1.log').write_bytes(b'\n'.join(rows))
            report=R.project(base)
            self.assertNotIn(secret,json.dumps(report))
            self.assertFalse(report['terminal_success'])
            self.assertEqual(report['boots'][0]['failures'][0]['step'],'old_instances_and_local_passwords')
    def test_projection_requires_both_boots_and_host_shutdown_receipt(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp)
            (base/'boot-2.log').write_text('CRABOT_X64_PHASE '+json.dumps({'name':'complete','facts':{},'success':True}))
            self.assertFalse(R.project(base)['terminal_success'])
    def test_wrong_old_size_rejected_before_unpack(self):
        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp)/'legacy.tar.gz'
            path.write_bytes(b'only a synthetic file')
            with self.assertRaisesRegex(ValueError,'size/type'): P.original_installer(path)
    def test_noninteractive_real_cli_confirmation_is_mandatory(self):
        tree=ast.parse((HERE/'sandbox-x64-legacy-guest.py').read_bytes())
        calls=[n for n in ast.walk(tree) if isinstance(n,ast.List) and len(n.elts)>2 and
               any(isinstance(l,ast.Constant) and l.value=='recover' for l in n.elts)]
        self.assertEqual(len(calls),2)
        self.assertTrue(all([l.value for l in c.elts if isinstance(l,ast.Constant)][-2:]==['--continue','--yes']
                            for c in calls))
    def test_original_and_target_inputs_are_identical_in_host_and_guest(self):
        self.assertEqual((P.OLD_SIZE,P.OLD_SHA,P.INSTALLER_SHA,P.SOURCE,P.SEAL,P.NEW_SHA),
                         (G.OLD_SIZE,G.OLD_SHA,G.OLD_INSTALLER,G.SOURCE,G.SEAL,G.NEW_SHA))
    def test_snapshot_diagnostic_uses_only_the_original_recovery_and_current_uid(self):
        job=copy.deepcopy(self.job)
        job['progress'].update(stage='snapshot_dispatched',current_uid=G.ACCOUNTS[G.A])
        job['progress']['error']={'code':'CRABOT_SYSTEM_CONVERSION_PERMIT',
            'message':'旧实例转换结果尚未核验，原数据和保护已保留；请检查员工本人诊断与保留备份。'}
        job['plan']['target']['id']=G.SEAL
        job['progress']['results'][0]['snapshot_dispatched']=True
        for name,row in zip(G.ACCOUNTS,job['progress']['results']):row['uid']=G.ACCOUNTS[name]
        with patch.object(G,'owner_snapshot_diagnostic',return_value={'log':'absent'}) as probe:
            snap=G.failed_snapshot(job)
            self.assertEqual(snap['cause'],'unclassified_helper_error')
            self.assertEqual(snap['owner'],G.A)
            self.assertEqual(snap['received'],[False,False])
            probe.assert_called_once_with(G.A,job['plan']['id'])
            job['progress']['current_uid']=0
            self.assertIsNone(G.failed_snapshot(job))
            job['progress']['current_uid']=G.ACCOUNTS[G.A]
            job['plan']['id']='private/elsewhere'
            self.assertIsNone(G.failed_snapshot(job))
            self.assertEqual(probe.call_count,1)

class OriginalTerminal(unittest.TestCase):
    def test_original_core_must_have_initialized_all_original_modules(self):
        modules = [{'id': name, 'status':'running'} for name in ('admin-web','crabot-agent','memory-default')]
        self.assertTrue(G.original_ready({'running':True,'modules':modules}))
        self.assertFalse(G.original_ready({'running':True,'modules':modules[:2]}))
        self.assertFalse(G.original_ready({'running':True,'modules':None}))
        modules[0] = {'module_id':'admin-web','status':'starting'}
        self.assertFalse(G.original_ready({'running':True,'modules':modules}))

    def test_owner_umask_applies_after_login_before_the_unchanged_original_command(self):
        with patch.object(G.pwd,'getpwnam') as lookup:
            lookup.return_value.pw_uid=G.ACCOUNTS[G.A]
            args=G.owner(G.A,'/bin/sh','-c','umask; printf "%s" "$1"','command','space retained')
        sudo_end=args.index('--')
        self.assertEqual(args[:sudo_end],['/usr/bin/sudo','-n','-H','-u',G.A])
        original_mask=os.umask(0o002)
        try:
            out=subprocess.check_output(args[sudo_end+1:],text=True)
        finally:
            os.umask(original_mask)
        mask,argv=out.splitlines()
        self.assertEqual(int(mask,8),0o077)
        self.assertEqual(argv,'space retained')

    def test_only_original_account_booleans_and_named_probe_stages_are_public(self):
        out=R.safe_failure({'step':'official_conversion_installer_prompt',
          'owner_checks':{G.A:{'manifest_bounded':True,'manifest_owner':False,
                               'account_identity':'private-value','account_note':'private-value'},
                          'private-value':{'manifest_owner':True}},
          'owner_probe':{G.A:'manifest',G.B:'private-value','private-value':'unavailable'}})
        self.assertEqual(out['owner_checks'],{G.A:{'manifest_owner':False,'manifest_bounded':True}})
        self.assertEqual(out['owner_probe'],{G.A:'manifest'})
        self.assertNotIn('private-value',json.dumps(out))

    def test_owner_log_projection_refuses_aliases_and_never_returns_source_text(self):
        with tempfile.TemporaryDirectory() as folder:
            target=Path(folder).resolve()/'maintenance.log'
            target.write_text('private sample '+str(G.NEW/'releases'/G.SEAL/'scripts/lib/system-legacy-data.mjs')+
                              ':128:28\n仍有未收口模块记录，未开始备份。\n')
            target.chmod(0o600)
            def run(file):
                return json.loads(subprocess.check_output([sys.executable,'-I','-B','-c',G.OWNER_SNAPSHOT_READER,
                    str(file),str(G.NEW/'releases'/G.SEAL)],text=True))
            self.assertEqual(run(target),{'log':'qualified','cause':'old_module_receipts','line':128})
            alias=target.with_name('alias')
            alias.symlink_to(target)
            self.assertEqual(run(alias),{'log':'unavailable'})
            target.chmod(0o644)
            self.assertEqual(run(target),{'log':'unavailable'})
            self.assertEqual(run(target.with_name('missing')),{'log':'absent'})

    def test_public_snapshot_projection_drops_unrecognized_values(self):
        row=R.safe_failure({'step':'new_boot_original_job_continue','snapshot_diagnostic':{
            'owner':G.A,'cause':'private-value','received':[True,False],'dispatched':[True,'private-value'],
            'log':'qualified','owner_cause':'private-value','line':121,'body':'private-value'}})
        self.assertEqual(row['snapshot_diagnostic'],{'owner':G.A,'received':[True,False],'log':'qualified','line':121})

    def test_normal_owner_confirmation_has_a_real_controlling_terminal(self):
        command = ('import os,sys; t=os.open("/dev/tty",os.O_RDWR); '
                   'os.write(t, b"confirm? "); answer=os.read(t, 64); '
                   'sys.exit(0 if answer.strip()==b"yes" else 1)')
        proc, master = G.start_pty([sys.executable, '-I', '-B', '-c', command])
        try:
            G.dialog(proc, master, [(b'confirm? ', b'yes')], 5)
            self.assertEqual(G.finish_pty(proc, master, 3), 0)
        finally:
            os.close(master)
            if proc.poll() is None: proc.kill()
            proc.wait(timeout=3)

    def test_preconfirmation_exit_keeps_only_fixed_public_facts(self):
        command = 'import sys; print("private-fixture-value", flush=True); sys.exit(17)'
        proc, master = G.start_pty([sys.executable, '-I', '-B', '-c', command])
        try:
            with tempfile.TemporaryFile() as private:
                with self.assertRaises(G.TerminalEnded) as caught:
                    G.dialog(proc, master, [(b'never offered', b'yes')], 5, private)
                private.seek(0)
                self.assertIn(b'private-fixture-value', private.read())
            error = caught.exception
            result=R.safe_failure({'step':'official_conversion_installer_prompt', 'exit':error.exit,
                  'terminal_ending':error.ending, 'clues':['legacy_directory','private-fixture-value'],
                  'stdout':'private-fixture-value'})
            self.assertEqual(result['exit'],17)
            self.assertIn(result['terminal_ending'],('pty_eio','eof','process_exit'))
            self.assertEqual(result['clues'],['legacy_directory'])
            self.assertNotIn('private-fixture-value',json.dumps(result))
        finally:
            os.close(master)
            if proc.poll() is None: proc.kill()
            proc.wait(timeout=3)

class PublicReceipt(unittest.TestCase):
    def facts(self):
        a,b='cqp100-a','cqp100-b'
        bind={a:{'uid':62178},b:{'uid':62179}}
        def uid(n):return '00000000-0000-4000-8000-'+str(n).zfill(12)
        same={'machine_id':'1'*32,'plan_digest':'a'*64,'job_id':uid(1),'source_fence_id':uid(2),'same_boot_attempt':uid(3)}
        facts={name:{} for boot in R.STEPS for name in boot}
        facts['fixed-inputs']={'source':R.SOURCE,'seal':R.SEAL,'candidate_sha256':R.NEW_SHA,'legacy_archive_sha256':R.OLD_SHA}
        facts['published-legacy-installed']={'actual_download_sha256':R.OLD_SHA,'actual_download_bytes':R.OLD_SIZE,'normal_public_command':True}
        facts['old-registered-pair']={'bindings':bind,'running':[a],'stopped':[b]}
        facts['before-reboot']={**same,'bindings':bind,'boot_id':uid(4),'code':'CRABOT_SYSTEM_LEGACY_REBOOT_REQUIRED',
                                'same_boot_no_data_changes':True,'original_old_stops_verified':True}
        facts['original-conversion-resumed']={**same,'original_bindings':bind,'original_boot':uid(4),'new_boot':uid(5),
                                               'new_boot_attempt':uid(6),'original_job_completed':True,'running':[a],'stopped':[b]}
        facts['converted-selection']={'running':[a],'stopped':[b],'imported_autostart_values':[False,False]}
        facts['complete']={'real_managed_old_external_worker':'not_exercised','final_original_leases_returned':True,'model_is_local_fixture':True}
        for n,k in enumerate(('converted-real-git','converted-work-reuse')):
            row={'online_work_zero':True,'deliveries':[],'actual_concurrent_git':[],'independent_committed_deliveries':[]}
            if n:row['same_slot_new_lease']=True
            for j in range(2):
                i=n*2+j+1
                row['deliveries'].append({'durable_admin_receipt':True,'trace':'trace-'+str(i),'commits':['synthetic']})
                row['actual_concurrent_git'].append({'pid':i+100,'apparmor':'fixture (enforce)','roles':{'work':{},'auxiliary':{}},
                                                    'slot':str(j),'domain':'domain-'+str(i)})
                row['independent_committed_deliveries'].append({'trace_id':'trace-'+str(i),'installed_TraceLog_foldFile':True,
                    'trace_sha256':str(i)*64,'journal_sha256':str(i+4)*64,'commit':str(i)*8,'journal_state':'committed'})
            facts[k]=row
        return facts
    def capture(self, directory, facts, tamper=False):
        all_=[]
        host={'normal_guest_final_shutdown':True,'acceleration':'kvm','guest_architecture':'x86_64','source':R.SOURCE,'seal':R.SEAL,
              'package_sha256':R.NEW_SHA,'phases':all_}
        for index,names in enumerate(R.STEPS,1):
            lines=[]
            for name in names:
                value={'name':name,'success':True,'facts':facts[name]}
                lines.append('CRABOT_X64_PHASE '+json.dumps(value))
                all_.append({'tag':'CRABOT_X64_PHASE','value':value})
            lines.append('reboot: Restarting system' if index==1 else 'reboot: Power down')
            (directory/('boot-'+str(index)+'.log')).write_text(chr(10).join(lines)+chr(10))
        if tamper:all_[0]['value']['facts']['seal']='x'
        (directory/'result.json').write_text(json.dumps(host))
        return R.project(directory)
    def test_project_includes_four_committed_and_two_distinct_kernel_boots(self):
        with tempfile.TemporaryDirectory() as t:
            report=self.capture(Path(t),self.facts())
            self.assertTrue(report['terminal_success'],report)
            self.assertNotEqual(report['conversion']['original_boot'],report['conversion']['new_boot'])
            self.assertEqual(report['old_external_worker'],'not_exercised')
            self.assertEqual(4,len({r['journal_sha256'] for r in report['committed_git_deliveries']}))
    def test_duplicate_delivery_wrong_job_wrong_machine_and_edited_host_are_rejected(self):
        for issue in ('duplicate_journal','same_boot','different_job','different_machine','edited_host'):
            facts=self.facts()
            after=facts['original-conversion-resumed']
            if issue=='duplicate_journal':facts['converted-work-reuse']['independent_committed_deliveries'][1]['journal_sha256']='6'*64
            if issue=='same_boot':after['new_boot']=after['original_boot']
            if issue=='different_job':after['job_id']=after['source_fence_id']
            if issue=='different_machine':after['machine_id']='2'*32
            with self.subTest(issue=issue), tempfile.TemporaryDirectory() as t:
                self.assertFalse(self.capture(Path(t),facts,tamper=issue=='edited_host')['terminal_success'])
if __name__=='__main__':
    unittest.main(verbosity=2)
