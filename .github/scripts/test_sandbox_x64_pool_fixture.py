"""Reject false pass from the retired pre-pool fixture before expensive KVM work."""
import importlib.util
from pathlib import Path
import tempfile
import json
import subprocess
import threading
import types
import unittest

spec=importlib.util.spec_from_file_location('business',Path(__file__).with_name('sandbox-x64-business-library.py'))
business=importlib.util.module_from_spec(spec)
spec.loader.exec_module(business)


class OriginalRetirement(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        business.STATE=Path(self.temp.name)
        (business.STATE/'plans').mkdir()
        (business.STATE/'domain-gc').mkdir()
        self.previous=({'domain_id':'original-domain'}, {'commitment_id':'original-C'},
            {'baseline_id':'slot','parent':{'memory_bytes':32},'lease':{'lease_id':'old-lease'}},[])
        self.current=[('work_slot',{'baseline_id':'slot','parent':{'memory_bytes':32},'lease':None})]

    def test_original_consumed_metadata_is_valid_only_after_C_and_lease_return(self):
        business.was_released(self.previous,self.current,None)
        for row in [('commitment',{'commitment_id':'original-C'}),
                    ('work_slot',{'baseline_id':'other-slot','lease':{'lease_id':'old-lease'}})]:
            with self.subTest(row=row), self.assertRaises(AssertionError):
                business.was_released(self.previous,self.current+[row],None)

    def test_missing_domain_cannot_hide_pending_original_files(self):
        for name in ['domain-','creation-','create-receipt-','deletion-source-']:
            p=business.STATE/'plans'/(name+'original-domain.json');p.write_text('{}')
            with self.subTest(name=name), self.assertRaises(AssertionError):
                business.was_released(self.previous,self.current,None)
            p.unlink()
        p=business.STATE/'domain-gc/original-domain.json';p.write_text('{}')
        with self.assertRaises(AssertionError):business.was_released(self.previous,self.current,None)

    def test_present_nonterminal_original_domain_is_rejected(self):
        with self.assertRaises(AssertionError):
            business.was_released(self.previous,self.current+[('domain',{'domain_id':'original-domain','state':'ready'})],None)


class SlotReuse(unittest.TestCase):
    def proof(self, slot, domain, lease, memory=128):
        return ({'domain_id': domain}, {'resources': {'memory_bytes': memory, 'pids': 16}},
                {'baseline_id': slot, 'lease': {'lease_id': lease}}, [])

    def test_concurrent_owners_can_exchange_the_original_slots(self):
        before = [self.proof('s1','d1','l1'), self.proof('s2','d2','l2',256)]
        after = [self.proof('s2','d3','l3',256), self.proof('s1','d4','l4')]
        business.verify_reused_slots(before, after)

    def test_each_original_slot_amount_and_new_identity_is_required(self):
        before = [self.proof('s1','d1','l1'), self.proof('s2','d2','l2')]
        valid = self.proof('s1','d3','l3')
        for invalid in [self.proof('s3','d4','l4'), self.proof('s1','d4','l4'),
                        self.proof('s2','d4','l4',64), self.proof('s2','d1','l4'),
                        self.proof('s2','d4','l1'), self.proof('s2','d3','l3')]:
            with self.subTest(proof=invalid), self.assertRaises(AssertionError):
                business.verify_reused_slots(before, [valid, invalid])


class TerminalDelivery(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name)
        release=self.root/'release';(release/'crabot-agent/dist/core').mkdir(parents=True)
        (release/'crabot-agent/dist/core/trace-log.js').write_text("exports.TraceLog=class{foldFile(p){return JSON.parse(require('fs').readFileSync(p))}}")
        (release/'.product-runtime/node/bin').mkdir(parents=True)
        import shutil
        (release/'.product-runtime/node/bin/node').symlink_to(shutil.which('node'))
        business.RELEASE=release;business.emit=lambda *args:None
        self.data=self.root/'data';self.traces=self.data/'agent/traces/traces-v4/2026-12-14';self.traces.mkdir(parents=True)
        journals=self.data/'admin/chat-delivery-journal';journals.mkdir(parents=True)
        (journals/'message.json').write_text(json.dumps({'platform_message_id':'original-message','state':'committed','finalized_content':'marker'}))
        self.row={'ended':False,'trace':{'trace_id':'original-trace','status':'completed','spans':[
          {'type':'tool_call','status':'completed','details':{'name':'mcp__git__git_log','is_error':False,'output_summary':'tool\n'+json.dumps({'log':'abc local qualification log 1'})}},
          {'type':'tool_call','status':'completed','details':{'name':'send_message','is_error':False,'input_summary':json.dumps({'content':'marker','channel_id':'admin-web','session_id':'admin-chat'}),'output_summary':'tool\n'+json.dumps({'platform_message_id':'original-message'})}}
        ]}}
        self.file=self.traces/'original.jsonl';self.file.write_text(json.dumps(self.row));self.fixture=types.SimpleNamespace(data=self.data)

    def test_committed_message_still_waits_for_original_trace_end(self):
        # The journal and successful send span are already present; only end is delayed.
        def finish():
            self.row['ended']=True
            replacement=self.traces/'next';replacement.write_text(json.dumps(self.row));replacement.replace(self.file)
        timer=threading.Timer(.5,finish);timer.start();self.addCleanup(timer.join)
        result=business.independently_fold_delivery(self.fixture,'marker','abc','local qualification log 1')
        self.assertEqual(result['trace_id'],'original-trace')
        self.assertEqual(result['journal_state'],'committed')

    def test_wrong_git_output_is_an_error_and_never_retried_as_pending(self):
        self.row['ended']=True;self.file.write_text(json.dumps(self.row))
        with self.assertRaises(subprocess.CalledProcessError):
            business.independently_fold_delivery(self.fixture,'marker','wrong-commit','local qualification log 1')

    def test_gate_subject_must_not_be_mistaken_for_commit_hash(self):
        self.row['ended']=True;self.file.write_text(json.dumps(self.row))
        with self.assertRaises(subprocess.CalledProcessError):
            business.independently_fold_delivery(self.fixture,'marker','local qualification log 1','local qualification log 1')



if __name__=='__main__':unittest.main()
