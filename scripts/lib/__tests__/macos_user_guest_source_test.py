"""Original small files, links and digests. Only guest-root ownership and CPU are simulated."""
import hashlib
import importlib.util
import json
import os
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("guest_source", Path(__file__).resolve().parents[1] / "macos_user_guest_source.py")
source = importlib.util.module_from_spec(spec)
spec.loader.exec_module(source)


def digest(data):
    return hashlib.sha256(data).hexdigest()


@unittest.skipUnless(os.name == "posix", "guest Core uses POSIX file permissions")
class GuestSource(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.root = self.base / "opt/crabot-mac-guest/core"
        self.pin = self.base / "run/crabot-mac-guest/init/core-release.sha256"
        self.pin.parent.mkdir(parents=True, mode=0o755)
        self.files = {}
        self.foreign = set()
        self.node = ".product-runtime/node/bin/node"
        for name, contents, mode in [
            ("package.json", b'{"version":"1.2.3"}', 0o644),
            ("product-runtime.json", json.dumps({"version":"1.2.3","platform":"linux","arch":"arm64",
                                                "executables":{"node":self.node}}).encode(), 0o644),
            ("cli.mjs", b"throw Error('unexecuted')", 0o644),
            ("scripts/lib/macos-user-guest-installation.mjs", b"ordinary fixture", 0o644),
            (self.node, b"test interpreter; never executed", 0o755),
        ]:
            file = self.root / name
            file.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
            file.write_bytes(contents)
            file.chmod(mode)
            self.files[name] = {"type":"file","size":len(contents),"sha256":digest(contents),"mode":mode}
        self.link = self.root / "bin/node"
        self.link.parent.mkdir(mode=0o755)
        self.link.symlink_to("../" + self.node)
        self.files["bin/node"] = {"type":"link","target":"../" + self.node}
        self.release = {"schema_version":1,"version":"1.2.3","commit":"a"*40,"source_dirty":False,
                        "platform":"linux","arch":"arm64"}
        # The published source under /opt is traversable even with a private test umask.
        self.root.parent.parent.chmod(0o755)
        self.root.parent.chmod(0o755)
        for folder in (self.root, *(p for p in self.root.rglob('*') if p.is_dir() and not p.is_symlink())):
            folder.chmod(0o755)
        self.publish()
        stack = self.enterContext(ExitStack())
        stack.enter_context(patch.object(source, 'CORE', self.root))
        stack.enter_context(patch.object(source, 'PIN', self.pin))
        stack.enter_context(patch.object(source.sys, 'platform', 'linux'))
        stack.enter_context(patch.object(source, 'machine', return_value='aarch64'))
        # Directly exercise the product mode, type and identity checks. Only host
        # ancestors outside this fixture are projected as the guest's real /.
        def fixture_stat(observed, name=None):
            attrs = {key:getattr(observed, key) for key in (
                'st_dev','st_ino','st_mode','st_uid','st_size','st_mtime_ns','st_ctime_ns','st_nlink')}
            attrs['st_uid'] = 31001 if observed.st_ino in self.foreign else 0
            if name is not None and (Path(name) == self.base or Path(name) in self.base.parents):
                attrs['st_mode'] = attrs['st_mode'] & ~0o7022 | 0o001
            return SimpleNamespace(**attrs)
        stack.enter_context(patch.object(source, 'lstat', side_effect=lambda p: fixture_stat(os.lstat(p), p)))
        stack.enter_context(patch.object(source, 'fstat', side_effect=lambda fd: fixture_stat(os.fstat(fd))))

    def publish(self):
        index = self.root / 'core-files.json'
        index.write_bytes((json.dumps({"schema_version":1,"files":self.files}, separators=(',',':'))+'\n').encode())
        index.chmod(0o644)
        self.release['inventory_sha256'] = digest(index.read_bytes())
        self.publish_release()

    def publish_release(self):
        manifest = self.root / 'core-release.json'
        manifest.write_bytes((json.dumps(self.release)+'\n').encode())
        manifest.chmod(0o644)
        self.pin.write_bytes((digest(manifest.read_bytes())+'\n').encode())
        self.pin.chmod(0o600)

    def refused(self):
        with self.assertRaises((OSError, ValueError)):
            source.verify_source()

    def test_original_inventory_accepts_real_internal_link_without_writing_or_executing(self):
        watched = [self.pin, self.root/'core-files.json', self.root/'core-release.json', self.root/self.node, self.link]
        stamps = lambda: [(p.lstat().st_ino,p.lstat().st_mtime_ns,p.lstat().st_ctime_ns) for p in watched]
        before = stamps()
        self.assertEqual(source.verify_source(), self.release['inventory_sha256'])
        self.assertEqual(source.verify_source(), self.release['inventory_sha256'])
        self.assertEqual(stamps(), before)

    def test_the_independent_pin_is_required_before_believing_a_matching_pair_on_disk(self):
        good = self.pin.read_bytes()
        for bogus in (good[:-1],good.upper(),b'0'*64+b'\n'):
            with self.subTest(bogus=bogus[:2]):
                self.pin.write_bytes(bogus)
                self.refused()
        self.pin.write_bytes(good)
        self.pin.rename(self.pin.with_suffix('.original'))
        self.pin.symlink_to(self.pin.with_suffix('.original'))
        self.refused()

    def test_dirty_foreign_or_unmatched_versions_and_damaged_inventory_are_refused(self):
        for key, changed in [('source_dirty',True),('arch','x64'),('platform','darwin'),('version','9.8.7')]:
            with self.subTest(key=key):
                original = self.release[key]
                self.release[key] = changed
                self.publish_release()
                self.refused()
                self.release[key] = original
        self.publish_release()
        with (self.root/'core-files.json').open('ab') as output:
            output.write(b' ')
        self.refused()

    def test_changed_missing_extra_and_unexpected_file_kinds_are_refused(self):
        original = self.root/self.node
        contents = original.read_bytes()
        original.write_bytes(b'X'*len(contents))
        self.refused()
        original.unlink()
        self.refused()
        original.write_bytes(contents)
        original.chmod(0o755)
        extra = self.root/'unchecked'
        extra.write_bytes(b'extra')
        self.refused()
        extra.unlink()
        os.mkfifo(extra)
        self.refused()

    def test_signed_bad_entry_or_desktop_payload_still_fails_guest_release_checks(self):
        helper = "scripts/lib/macos-user-guest-installation.mjs"
        original = self.files[helper]
        for record in (None, {"type": "file", "size": 0, "mode": 0o644}, {"type": "link", "target": "cli.mjs"}):
            with self.subTest(record=record):
                self.files[helper] = record
                self.publish()
                self.refused()
        self.files[helper] = original
        desktop = self.root / "desktop-host.json"
        desktop.write_bytes(b"{}")
        desktop.chmod(0o644)
        self.files["desktop-host.json"] = {"type": "file", "size": 2, "sha256": digest(b"{}"), "mode": 0o644}
        self.publish()
        self.refused()

    def test_link_escape_and_foreign_or_writable_parent_cannot_be_adopted(self):
        other = self.base/'other'
        other.write_bytes(b'not executable')
        target = os.path.relpath(other,self.link.parent)
        self.link.unlink()
        self.link.symlink_to(target)
        self.files['bin/node']['target'] = target
        self.publish()
        self.refused()
        self.link.unlink()
        self.link.symlink_to('../'+self.node)
        self.files['bin/node']['target'] = '../'+self.node
        self.publish()
        for file in (self.pin.parent, self.root.parent, self.root/'scripts', self.root/self.node, self.link):
            self.foreign.add(file.lstat().st_ino)
            self.refused()
            self.foreign.clear()
        self.root.parent.chmod(0o777)
        self.refused()

    def test_kernel_must_resolve_the_original_link_with_its_trailing_slash(self):
        target = "../" + self.node + "/"
        self.link.unlink()
        self.link.symlink_to(target)
        self.files["bin/node"]["target"] = target
        self.publish()
        with self.assertRaises(NotADirectoryError):
            self.link.stat()
        self.refused()

    def test_source_ancestors_must_allow_traversal_while_pin_parents_can_be_private(self):
        self.pin.parent.chmod(0o700)
        for folder in (self.root.parent, self.root.parent.parent):
            with self.subTest(folder=folder.name):
                folder.chmod(0o711)
                self.assertEqual(source.verify_source(), self.release["inventory_sha256"])
                folder.chmod(0o700)
                self.refused()
                folder.chmod(0o711)


if __name__ == '__main__':
    unittest.main()
