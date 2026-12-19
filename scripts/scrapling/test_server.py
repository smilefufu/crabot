import asyncio
import inspect
import os
from pathlib import Path
import tempfile
from unittest.mock import Mock, patch
import server
import unittest
from server import enforce_headless


class HeadlessPolicyTest(unittest.TestCase):
    def test_schema_and_ordinary_defaults_are_preserved(self):
        async def native(url: str, headless: bool = True, cdp_url: str | None = None) -> dict:
            return dict(url=url, headless=headless, cdp_url=cdp_url)
        guarded = enforce_headless(native)
        self.assertEqual(inspect.signature(guarded), inspect.signature(native))
        self.assertTrue(asyncio.run(guarded("https://example.com"))["headless"])
        with self.assertRaisesRegex(Exception, "headless=true"):
            asyncio.run(guarded("https://example.com", headless=False))
        remote = asyncio.run(guarded("https://example.com", headless=False, cdp_url="https://remote.example"))
        self.assertFalse(remote["headless"])
        self.assertEqual(remote["cdp_url"], "https://remote.example")


class PrivateBrowserPathsTest(unittest.TestCase):
    def test_linux_config_ignores_inherited_other_user_paths(self):
        with tempfile.TemporaryDirectory() as data:
            async def capture():
                expected = str(Path(data) / "scrapling" / "config")
                self.assertEqual(os.environ["XDG_CONFIG_HOME"], expected)
                self.assertEqual(os.environ["CHROME_CONFIG_HOME"], expected)
                self.assertTrue(Path(os.environ["TMPDIR"]).is_relative_to(Path(data)))
            with patch.dict(os.environ, {
                "CRABOT_SCRAPLING_DATA_DIR": data,
                "XDG_CONFIG_HOME": "/inaccessible/other-user/config",
                "CHROME_CONFIG_HOME": "/inaccessible/other-user/chrome",
            }), patch.object(server.sys, "platform", "linux"), patch.object(server, "serve", capture):
                try:
                    server.main()
                finally:
                    tempfile.tempdir = None


class ManagedSandboxPolicyTest(unittest.TestCase):
    def test_standard_system_browser_enables_nested_sandbox_and_keeps_fixed_target(self):
        from types import SimpleNamespace

        async def browser(headless=True, cdp_url=None, executable_path=None, real_chrome=False):
            return headless

        upstream = SimpleNamespace(**{
            name: browser for name in ("open_session", "fetch", "bulk_fetch", "stealthy_fetch", "bulk_stealthy_fetch")
        })
        with patch.object(server.sys, "platform", "linux"), patch.dict(os.environ, {
            "CRABOT_SCRAPLING_SYSTEM": "1", "DISPLAY": ":63",
        }), patch.object(server, "paired_linux_core", return_value=False), patch.object(server, "enable_managed_browser_sandbox") as enable:
            server.apply_browser_policy(upstream, "/fixed/chromium")

        enable.assert_called_once_with(fixed_executable="/fixed/chromium", managed_display=None)
        for method in vars(upstream).values():
            self.assertEqual(inspect.signature(method), inspect.signature(browser))
            self.assertTrue(asyncio.run(method()))
            with self.assertRaisesRegex(Exception, "headless=true"):
                asyncio.run(method(headless=False))
            for options in ({"cdp_url": "https://remote.invalid"}, {"executable_path": "/custom/browser"}, {"real_chrome": True}):
                with self.assertRaisesRegex(Exception, "随发行的 Chromium"):
                    asyncio.run(method(**options))

    def test_system_launch_keeps_the_bundled_executable_when_context_options_are_merged(self):
        async def launch(browser, *, executable_path=None, channel=None, chromium_sandbox=False, args=()):
            return executable_path, chromium_sandbox

        chromium = type("BrowserType", (), {"name": "chromium"})()
        guarded = server.enforce_browser_sandbox(launch, fixed_executable="/fixed/chromium")
        self.assertEqual(asyncio.run(guarded(chromium)), ("/fixed/chromium", True))
        self.assertEqual(asyncio.run(guarded(chromium, executable_path="/fixed/chromium")), ("/fixed/chromium", True))
        for options in ({"executable_path": "/unqualified/browser"}, {"channel": "chrome"}):
            with self.assertRaisesRegex(Exception, "随发行的 Chromium"):
                asyncio.run(guarded(chromium, **options))

    def test_system_headed_launch_has_only_the_verified_display_and_keeps_the_sandbox(self):
        async def launch(browser, **kwargs):
            return kwargs

        chromium = type("BrowserType", (), {"name": "chromium"})()
        display = Mock()
        display.client_environment.return_value = {"DISPLAY": ":99", "XAUTHORITY": "/tmp/private/Xauthority"}
        guarded = server.enforce_browser_sandbox(launch, fixed_executable="/fixed/chromium", managed_display=display)
        result = asyncio.run(guarded(chromium, headless=False, env={
            "DISPLAY": ":17", "XAUTHORITY": "/unverified", "WAYLAND_DISPLAY": "wayland-0", "OTHER": "kept",
        }, args=["--lang=zh"]))
        self.assertEqual(result["env"], {"DISPLAY": ":99", "XAUTHORITY": "/tmp/private/Xauthority", "OTHER": "kept"})
        self.assertEqual(result["args"], ["--lang=zh", "--ozone-platform=x11"])
        self.assertEqual(result["executable_path"], "/fixed/chromium")
        self.assertTrue(result["chromium_sandbox"])
        for flag in ("--display=:17", "--ozone-platform=wayland", "--ozone-platform-hint=auto"):
            with self.assertRaisesRegex(Exception, "受管桌面"):
                asyncio.run(guarded(chromium, headless=False, args=[flag]))
        display.client_environment.assert_called_once()
        display.client_environment.side_effect = RuntimeError("MANAGED_DISPLAY_EXITED")
        with self.assertRaisesRegex(RuntimeError, "MANAGED_DISPLAY_EXITED"):
            asyncio.run(guarded(chromium, headless=False))

    def test_explicit_headed_method_preserves_ordinary_headless_default_and_denies_cdp(self):
        async def browser(headless=True, cdp_url=None):
            return headless

        guarded = enforce_headless(browser, managed_system=True, allow_headed=True)
        self.assertTrue(asyncio.run(guarded()))
        self.assertFalse(asyncio.run(guarded(headless=False)))
        with self.assertRaisesRegex(Exception, "随发行的 Chromium"):
            asyncio.run(guarded(headless=False, cdp_url="http://other.invalid"))

    @unittest.skipUnless(hasattr(os, 'getuid'), 'Unix package identity')
    def test_deb_identity_enables_guard_only_for_root_owned_fixed_package(self):
        import json
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as directory:
            resources = Path(directory) / 'resources'
            core = resources / 'core'
            core.mkdir(parents=True)
            host = core / 'desktop-host.json'
            host.write_text(json.dumps({'schema_version': 1, 'platform': 'linux', 'arch': 'x64'}))
            marker = resources / 'package-type'
            marker.write_text('deb\n')
            original = Path.lstat
            def packaged_stat(file, *args, **kwargs):
                info = original(file, *args, **kwargs)
                return SimpleNamespace(st_mode=info.st_mode, st_uid=0, st_nlink=info.st_nlink, st_size=info.st_size)
            with patch.object(server, 'RUNTIME', core / '.scrapling-runtime-test'), patch.object(server.sys, 'platform', 'linux'):
                with patch.object(Path, 'lstat', packaged_stat):
                    self.assertTrue(server.paired_linux_core())
                    marker.write_text('invalid')
                    with self.assertRaisesRegex(RuntimeError, 'DEB'):
                        server.paired_linux_core()
                marker.write_text('deb')
                if os.getuid() != 0:
                    with self.assertRaisesRegex(RuntimeError, 'DEB'):
                        server.paired_linux_core()

    def test_real_sdk_default_false_is_replaced_only_for_local_chromium_launch(self):
        async def launch(browser, *, chromium_sandbox=False, args=()):
            return {'sandbox': chromium_sandbox, 'args': args}
        guarded = server.enforce_browser_sandbox(launch)
        chromium = type('BrowserType', (), {'name': 'chromium'})()
        other = type('BrowserType', (), {'name': 'firefox'})()
        self.assertEqual(inspect.signature(guarded), inspect.signature(launch))
        self.assertTrue(asyncio.run(guarded(chromium))['sandbox'])
        self.assertFalse(asyncio.run(guarded(other))['sandbox'])
        self.assertTrue(asyncio.run(guarded(chromium, args=['--disable-setuid-sandbox']))['sandbox'])
        for option in ['--no-sandbox', '--no-sandbox=false', '--disable-namespace-sandbox', '--disable-seccomp-filter-sandbox', '--single-process', '--disable-gpu-sandbox']:
            with self.assertRaisesRegex(Exception, '沙箱'):
                asyncio.run(guarded(chromium, args=[option]))
        with self.assertRaisesRegex(Exception, '沙箱'):
            asyncio.run(guarded(chromium, chromium_sandbox=False))

    def test_both_frozen_async_sdks_are_wrapped_once_without_changing_remote_cdp(self):
        from playwright.async_api import BrowserType as PlaywrightBrowserType
        from patchright.async_api import BrowserType as PatchrightBrowserType
        originals = {(cls, name): getattr(cls, name) for cls in (PlaywrightBrowserType, PatchrightBrowserType)
                     for name in ('launch', 'launch_persistent_context', 'connect_over_cdp')}
        try:
            server.enable_managed_browser_sandbox()
            for (cls, name), original in originals.items():
                current = getattr(cls, name)
                self.assertEqual(inspect.signature(current), inspect.signature(original))
                if name == 'connect_over_cdp':
                    self.assertIs(current, original)
                else:
                    self.assertTrue(current._crabot_managed_sandbox)
            once = {key: getattr(*key) for key in originals}
            server.enable_managed_browser_sandbox()
            for key, value in once.items():
                self.assertIs(getattr(*key), value)
        finally:
            for (cls, name), original in originals.items():
                setattr(cls, name, original)

    def test_paired_identity_does_not_change_legacy_cli_or_other_platforms(self):
        import json
        with tempfile.TemporaryDirectory() as directory:
            core = Path(directory)
            host = core / 'desktop-host.json'
            with patch.object(server, 'RUNTIME', core / '.scrapling-runtime-test'), patch.object(server.sys, 'platform', 'linux'):
                self.assertFalse(server.paired_linux_core())
                host.write_text(json.dumps({'schema_version': 1, 'platform': 'linux', 'arch': 'x64'}))
                self.assertFalse(server.paired_linux_core())
                host.write_text(json.dumps({'schema_version': 2, 'platform': 'linux', 'arch': 'x64'}))
                self.assertTrue(server.paired_linux_core())
                host.write_text(json.dumps({'schema_version': 2, 'platform': 'linux', 'arch': 'x64', 'disable_sandbox': True}))
                with self.assertRaisesRegex(RuntimeError, 'desktop'):
                    server.paired_linux_core()
                host.write_text('invalid')
                with self.assertRaises(Exception):
                    server.paired_linux_core()
                host.unlink()
                target = core / 'elsewhere'
                target.write_text(json.dumps({'schema_version': 2, 'platform': 'linux', 'arch': 'x64'}))
                host.symlink_to(target)
                with self.assertRaisesRegex(RuntimeError, 'desktop'):
                    server.paired_linux_core()
            with patch.object(server, 'RUNTIME', core / '.scrapling-runtime-test'), patch.object(server.sys, 'platform', 'darwin'):
                self.assertFalse(server.paired_linux_core())


if __name__ == "__main__":
    unittest.main()
