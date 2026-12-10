"""Cold boot may not have created its recovery receipt yet; unknown bytes still reject."""
import ast
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest


class RecoveryReadiness(unittest.TestCase):
    def setUp(self):
        source = Path(__file__).with_name('sandbox-x64-materials-guest.py')
        tree = ast.parse(source.read_text())
        function, = [node for node in ast.walk(tree) if isinstance(node, ast.FunctionDef) and node.name == 'ready']
        self.directory = tempfile.TemporaryDirectory()
        self.state = Path(self.directory.name)
        self.file = self.state / 'boot-recovery.json'
        path = lambda value: SimpleNamespace(read_text=lambda: 'current-boot') if value == '/proc/sys/kernel/random/boot_id' else Path(value)
        namespace = {'STATE': self.state, 'Path': path, 'json': json, 'SEAL': 'current-seal'}
        exec(compile(ast.Module(body=[function], type_ignores=[]), str(source), 'exec'), namespace)
        self.ready = namespace['ready']

    def tearDown(self):
        self.directory.cleanup()

    def record(self, **changes):
        value = {'phase': 'prepared', 'steps': [{'status': 'completed'}] * 13,
                 'binding': {'boot_id': 'current-boot', 'core_id': 'current-seal'}}
        value.update(changes)
        self.file.write_text(json.dumps({'current': value}))

    def test_receipt_can_appear_after_the_first_observation(self):
        self.assertFalse(self.ready())
        self.record(phase='preparing')
        self.assertFalse(self.ready())
        self.record()
        self.assertTrue(self.ready())

    def test_another_boot_or_release_is_not_ready(self):
        self.record(binding={'boot_id': 'old-boot', 'core_id': 'current-seal'})
        self.assertFalse(self.ready())
        self.record(binding={'boot_id': 'current-boot', 'core_id': 'old-seal'})
        self.assertFalse(self.ready())

    def test_invalid_receipt_is_not_treated_as_temporarily_absent(self):
        self.file.write_text('{')
        with self.assertRaises(json.JSONDecodeError):
            self.ready()


if __name__ == '__main__':
    unittest.main()
