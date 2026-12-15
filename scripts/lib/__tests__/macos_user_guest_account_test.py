import grp
import io
import pwd
import stat
import subprocess
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import macos_user_guest_account as account


TAG = 'd03a2a85c012df33bda1b9eb25dc2967'


class AccountTests(unittest.TestCase):
    def setUp(self):
        self.db = {key: [] for key in ('passwd', 'group', 'shadow', 'gshadow', 'subuid', 'subgid')}
        self.home = None
        self.permission = []
        self.extra = []
        self.other_users = []
        self.other_groups = []
        self.getuid = self.replace(account.os, 'getuid', return_value=0)
        self.replace(account.os, 'geteuid', return_value=0)
        self.replace(account.sys, 'platform', new='linux')
        self.replace(account, '_protected', side_effect=lambda *args: self.permission.append(args))
        self.replace(account, '_rows', side_effect=lambda name, *args: self.db[name])
        self.replace(account, '_home_stat', side_effect=lambda: self.home)
        self.replace(account.pwd, 'getpwnam', side_effect=lambda name: self.lookup(self.passwd(), 'pw_name', name))
        self.replace(account.pwd, 'getpwuid', side_effect=lambda uid: self.lookup(self.passwd(), 'pw_uid', uid))
        self.replace(account.grp, 'getgrnam', side_effect=lambda name: self.lookup(self.groups(), 'gr_name', name))
        self.replace(account.grp, 'getgrgid', side_effect=lambda gid: self.lookup(self.groups(), 'gr_gid', gid))
        self.replace(account.pwd, 'getpwall', side_effect=lambda: self.passwd() + self.other_users)
        self.replace(account.grp, 'getgrall', side_effect=lambda: self.groups() + self.other_groups)
        self.replace(account.os, 'getgrouplist', side_effect=lambda name, primary: [primary, *self.extra])
        self.run = self.replace(account.subprocess, 'run', side_effect=self.useradd)

    def replace(self, obj, name, **kwargs):
        p = mock.patch.object(obj, name, **kwargs)
        self.addCleanup(p.stop)
        return p.start()

    @staticmethod
    def lookup(rows, key, value):
        for row in rows:
            if getattr(row, key) == value:
                return row
        raise KeyError(value)

    def passwd(self):
        return [pwd.struct_passwd((n, pw, int(u), int(g), text, home, shell)) for n, pw, u, g, text, home, shell in self.db['passwd']]

    def groups(self):
        return [grp.struct_group((n, pw, int(gid), [v for v in members.split(',') if v])) for n, pw, gid, members in self.db['group']]

    def useradd(self, args, **options):
        self.assertEqual(args[0], '/usr/sbin/useradd')
        self.assertEqual(args[-1], 'crabotwork')
        self.assertEqual(options['cwd'], '/')
        self.assertEqual(options['stdin'], subprocess.DEVNULL)
        self.assertTrue(options['check'])
        self.assertNotIn('shell', options)
        self.assertIn('--user-group', args)
        self.assertIn('--create-home', args)
        for flag, value in (('--uid', '31001'), ('--home-dir', '/home/crabotwork'), ('--shell', '/usr/sbin/nologin')):
            self.assertEqual(args[args.index(flag) + 1], value)
        overrides = [args[i+1] for i in range(len(args)) if args[i] == '-K']
        self.assertEqual(set(overrides), {'GID_MIN=31001', 'GID_MAX=31001', 'HOME_MODE=0700', 'SUB_UID_COUNT=0', 'SUB_GID_COUNT=0'})
        marker = args[args.index('--password') + 1]
        self.assertTrue(marker.startswith('!') and TAG in marker)
        self.db['passwd'] = [['crabotwork','x','31001','31001','','/home/crabotwork','/usr/sbin/nologin']]
        self.db['group'] = [['crabotwork','x','31001','']]
        self.db['shadow'] = [['crabotwork', marker, '20000','0','99999','7','','','']]
        self.db['gshadow'] = [['crabotwork','!','','']]
        self.home = SimpleNamespace(st_mode=stat.S_IFDIR | 0o700, st_uid=31001, st_gid=31001)
        return subprocess.CompletedProcess(args, 0)

    def test_new_fixed_identity_then_only_verify_without_creating_more_state(self):
        account.require_vacant()
        account.ensure_account(TAG, True)
        self.assertIn(('/usr/sbin/useradd', False), self.permission)
        self.assertIn(('/usr/sbin/nologin', False), self.permission)
        account.ensure_account(TAG, True)
        account.ensure_account(TAG, False)
        self.assertEqual(1, self.run.call_count)
        with self.assertRaises(ValueError):
            account.require_vacant()

    def test_no_creation_without_persisted_valid_tag_explicit_create_and_root(self):
        for tag, create in ((None, True), ('a'*31, True), ('A'*32, True), (TAG+'\n', True), (TAG, 1), (TAG, False)):
            with self.subTest(tag=tag, create=create), self.assertRaises(ValueError):
                account.ensure_account(tag, create)
        self.getuid.return_value = 31001
        with self.assertRaises(ValueError):
            account.ensure_account(TAG, True)
        self.run.assert_not_called()

    def test_preexisting_id_group_path_or_memberships_refuse_before_mutation(self):
        cases = [('passwd',['other','x','31001','1000','','/home/other','/bin/sh']),
                 ('passwd',['other','x','1000','31001','','/home/other','/bin/sh']),
                 ('passwd',['other','x','1000','1000','','/home/crabotwork','/bin/sh']),
                 ('group',['other','x','31001','']), ('group',['crabotwork','x','1000','']),
                 ('group',['docker','x','998','crabotwork']), ('shadow',['crabotwork','!', '', '', '', '', '', '', '']),
                 ('gshadow',['docker','!','crabotwork','']), ('gshadow',['another','!','','crabotwork']),
                 ('subuid',['crabotwork','100000','65536']), ('subgid',['31001','100000','65536']),
                 ('subuid',['another','31000','4'])]
        for key, row in cases:
            with self.subTest(key=key, row=row):
                self.db[key].append(row)
                with self.assertRaises(ValueError): account.require_vacant()
                with self.assertRaises(ValueError): account.ensure_account(TAG, True)
                self.db[key].remove(row)
        self.home = SimpleNamespace(st_mode=stat.S_IFLNK | 0o777, st_uid=31001, st_gid=31001)
        with self.assertRaises(ValueError): account.ensure_account(TAG, True)
        self.run.assert_not_called()

    def test_only_protected_original_shadow_proves_this_creation(self):
        account.ensure_account(TAG, True)
        self.db['passwd'][0][4] = 'crabot-' + TAG
        for marker in ['!', '*', '!crabot-' + '9' * 32, TAG, '', '$6$hash']:
            self.db['shadow'][0][1] = marker
            with self.subTest(marker=marker), self.assertRaises(ValueError):
                account.ensure_account(TAG, True)
        self.assertEqual(self.run.call_count, 1)

    def test_private_primary_group_and_name_cannot_be_shared_by_a_different_nss_identity(self):
        guest = pwd.struct_passwd(('foreign','x',61555,31001,'','/other','/usr/sbin/nologin'))
        self.other_users.append(guest)
        with self.assertRaises(ValueError): account.require_vacant()
        self.other_users.clear()
        account.ensure_account(TAG, True)
        self.other_users.append(guest)
        with self.assertRaises(ValueError): account.ensure_account(TAG, False)
        self.other_users.clear()
        self.other_groups.append(grp.struct_group(('foreign','x',31111,['crabotwork'])))
        with self.assertRaises(ValueError): account.ensure_account(TAG, False)
        self.assertEqual(1, self.run.call_count)

    def test_original_lock_never_admits_extra_authority_or_replaces_missing_home(self):
        account.ensure_account(TAG, True)
        changes = [('passwd',0,5,'/other'), ('passwd',0,6,'/bin/sh'), ('group',0,3,'other'),
                   ('gshadow',0,1,'some-hash'), ('gshadow',0,2,'other'), ('gshadow',0,3,'other')]
        for db, row, column, value in changes:
            with self.subTest(db=db,column=column,value=value):
                old = self.db[db][row][column]
                self.db[db][row][column] = value
                with self.assertRaises(ValueError): account.ensure_account(TAG, False)
                self.db[db][row][column] = old
        self.extra.append(998)
        with self.assertRaises(ValueError): account.ensure_account(TAG, False)
        self.extra.clear()
        for self.home in [None, SimpleNamespace(st_mode=stat.S_IFDIR|0o750,st_uid=31001,st_gid=31001),
                          SimpleNamespace(st_mode=stat.S_IFDIR|0o700,st_uid=31001,st_gid=1000)]:
            with self.assertRaises(ValueError): account.ensure_account(TAG, True)
        self.assertEqual(1, self.run.call_count)

    def test_unknown_tool_outcome_is_not_replayed_within_the_attempt(self):
        def interrupted(args, **opts):
            self.useradd(args, **opts)
            raise subprocess.TimeoutExpired(args, 20)
        self.run.side_effect = interrupted
        with self.assertRaises(ValueError) as result:
            account.ensure_account(TAG, True)
        self.assertNotIn(TAG, str(result.exception))
        self.assertEqual(self.run.call_count, 1)
        account.ensure_account(TAG, True)
        self.assertEqual(self.run.call_count, 1)


class LocalRecordTests(unittest.TestCase):
    def test_local_shadow_proof_is_pinned_root_owned_bounded_and_private(self):
        content = b'crabotwork:!:20000:0:99999:7:::\n'
        source = SimpleNamespace(st_mode=stat.S_IFREG | 0o640, st_uid=0, st_nlink=1,
                                 st_size=len(content), st_dev=11, st_ino=20, st_ctime_ns=100)
        with mock.patch.object(account.os, 'open', return_value=42) as opened, \
             mock.patch.object(account.os, 'fdopen', side_effect=lambda *_: io.BytesIO(content)), \
             mock.patch.object(account.os, 'fstat', return_value=source), \
             mock.patch.object(account.os, 'lstat', return_value=source) as lstat:
            self.assertEqual(account._rows('shadow', 9)[0][0], 'crabotwork')
            path, flags = opened.call_args.args
            self.assertEqual(path, '/etc/shadow')
            self.assertTrue(flags & account.os.O_NOFOLLOW and flags & account.os.O_NONBLOCK)
            for field, invalid in [('st_mode',stat.S_IFREG | 0o644), ('st_uid',31001), ('st_nlink',2), ('st_size',2**21)]:
                old = getattr(source, field)
                setattr(source, field, invalid)
                with self.assertRaises(ValueError): account._rows('shadow', 9)
                setattr(source, field, old)
            lstat.return_value = SimpleNamespace(st_dev=11, st_ino=21, st_ctime_ns=100)
            with self.assertRaises(ValueError): account._rows('shadow', 9)


if __name__ == '__main__':
    unittest.main()
