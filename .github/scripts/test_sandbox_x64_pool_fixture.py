"""Reject false pass from the retired pre-pool fixture before expensive KVM work."""
import importlib.util
from pathlib import Path
import tempfile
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


if __name__=='__main__':unittest.main()
