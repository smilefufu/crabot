"""Exercise the staged guest's original boot and account checks before starting KVM."""
import ast
import copy
import json
import sys
import tempfile
import unittest
from pathlib import Path


def staged_check(guest):
    script = ast.parse(guest.read_bytes())
    functions = {node.name: node for node in script.body if isinstance(node, ast.FunctionDef)}
    assert any(isinstance(node, ast.Call) and isinstance(node.func, ast.Name)
               and node.func.id == 'verify_manual_pool_repair' for node in ast.walk(functions['repair']))
    assert not any(isinstance(node, ast.Constant) and node.value == 'boot-instances.json'
                   for node in ast.walk(script))
    namespace = {'json': json}
    code = ast.Module(body=[functions['verify_manual_pool_repair']], type_ignores=[])
    exec(compile(code, str(guest), 'exec'), namespace)
    return namespace['verify_manual_pool_repair']


class ManualRepair(unittest.TestCase):
    def setUp(self):
        location = tempfile.TemporaryDirectory()
        self.addCleanup(location.cleanup)
        self.state = Path(location.name)
        self.boot = {'binding': {'boot_id': 'new', 'core_id': 'seal'}, 'source_boot_id': 'old',
                     'operation_id': 'original', 'phase': 'prepared'}
        self.stock = {'context': {name: copy.deepcopy(self.boot[name]) for name in ('binding', 'source_boot_id', 'operation_id')},
                      'autostart_invocation_id': None,
                      'accounts': [{'uid': uid, 'phase': 'prepared', 'autostart': 'off'} for uid in (101, 102)]}

    def check(self, boot, stock):
        (self.state / 'boot-recovery.json').write_text(json.dumps({'current': boot}))
        (self.state / 'pool-boot.json').write_text(json.dumps({'current': stock}))
        observe(self.state, 'new', 'old', 'seal', {101, 102})

    def test_original_boot_and_both_idle_accounts(self):
        self.check(self.boot, self.stock)

    def test_stale_boot_or_different_original_operation(self):
        for key, value in [('source_boot_id', 'other'), ('binding', {'boot_id': 'old', 'core_id': 'seal'}),
                           ('binding', {'boot_id': 'new', 'core_id': 'other'}), ('phase', 'recovering')]:
            with self.subTest(key=key, value=value), self.assertRaises(AssertionError):
                self.check({**self.boot, key: value}, self.stock)
        with self.assertRaises(AssertionError):
            self.check(self.boot, {**self.stock, 'context': {**self.stock['context'], 'operation_id': 'another'}})

    def test_missing_duplicate_blocked_or_restarted_account(self):
        a, b = self.stock['accounts']
        for pair in [[], [a, a], [a, {**b, 'uid': 99}], [a, {**b, 'phase': 'blocked'}],
                     [a, {**b, 'autostart': 'attempted'}]]:
            with self.subTest(pair=pair), self.assertRaises(AssertionError):
                self.check(self.boot, {**self.stock, 'accounts': pair})
        with self.assertRaises(AssertionError):
            self.check(self.boot, {**self.stock, 'autostart_invocation_id': 'armed'})


if __name__ == '__main__':
    observe = staged_check(Path(sys.argv.pop(1)))
    unittest.main()
