"""Fresh unconfigured instances may be degraded, never unhealthy or missing."""
import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('business', Path(__file__).with_name('sandbox-x64-business-library.py'))
business = importlib.util.module_from_spec(spec)
spec.loader.exec_module(business)
A, B = business.ACCOUNTS


class OperationalStatus(unittest.TestCase):
    def test_degraded_is_operational_before_model_configuration(self):
        self.assertTrue(business.operational_instances({A: 'running / healthy', B: 'running / degraded'}, {A, B}))

    def test_missing_unknown_or_unhealthy_is_rejected(self):
        for snapshot in [{A: 'running / healthy'}, {A: 'running / healthy', B: 'running / 未就绪'},
                         {A: 'running / unhealthy', B: 'running / healthy'}, {A: 'running', B: 'running / healthy'}]:
            with self.subTest(snapshot=snapshot):
                self.assertFalse(business.operational_instances(snapshot, {A, B}))

    def test_original_autostart_selection_is_exact(self):
        self.assertTrue(business.operational_instances({A: 'running / degraded', B: 'stopped'}, {A}))
        self.assertFalse(business.operational_instances({A: 'running / healthy', B: 'running / healthy'}, {A}))


if __name__ == '__main__':
    unittest.main()
