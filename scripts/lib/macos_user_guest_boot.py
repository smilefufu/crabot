"""Fixed boot steps selected locally by the measured init and the guest's systemd."""

from contextlib import contextmanager
import os
from pathlib import Path
import sys

INIT = Path('/run/crabot-mac-guest/init')
PROGRAM = INIT / 'macos_user_guest_boot.py'
SERVICE = 'crabot-mac-guest-prepare.service'


def _verify_role(role):
    if (sys.platform != 'linux' or os.getuid() != 0 or os.geteuid() != 0 or os.getppid() != 1
            or Path(__file__) != PROGRAM or PROGRAM.resolve(strict=True) != PROGRAM
            or sys.orig_argv != ['/usr/bin/python3', '-I', '-S', '-B', str(PROGRAM), role]
            or 'crabot.mac_guest=1' not in Path('/proc/cmdline').read_text().split()):
        raise ValueError()
    mounts = [row.split(' - ')[1].split()[0] for row in Path('/proc/self/mountinfo').read_text().splitlines()
              if row.split()[4] == '/run']
    if mounts != ['tmpfs']:
        raise ValueError()
    from macos_user_guest_activation import _secure_file, _unit
    _secure_file(PROGRAM)
    if role == 'prepare':
        service = Path('/run/systemd/system') / SERVICE
        _secure_file(service)
        _secure_file(INIT / SERVICE)
        unit = _unit(SERVICE)
        if (os.readlink('/proc/1/exe') != os.path.realpath('/usr/lib/systemd/systemd')
                or unit['MainPID'] != str(os.getpid()) or unit['FragmentPath'] != str(service)
                or service.read_bytes() != (INIT / SERVICE).read_bytes()):
            raise ValueError()
    elif Path('/proc/1/comm').read_text().strip() == 'systemd':
        raise ValueError()


def run(args):
    stage = 'ROLE'
    repair_hint = ''
    try:
        if args not in (['machine'], ['prepare']):
            raise ValueError()
        role = args[0]
        _verify_role(role)
        stage = 'SOURCE'
        from macos_user_guest_source import verify_source
        core_id = verify_source()
        stage = role.upper()
        if role == 'machine':
            from macos_user_guest_first_boot import initialize_machine
            initialize_machine(core_id)
        else:
            from macos_user_guest_prepare import prepare_original

            @contextmanager
            def describe_step(hint):
                nonlocal repair_hint
                try:
                    yield
                except Exception:
                    repair_hint = f' {hint}请保留原盘，修复后重新启动原实例进行核验。'
                    raise

            prepare_original(core_id, describe_step)
        return 0
    except Exception:
        print(f'CRABOT_MAC_GUEST_{stage}_UNVERIFIED{repair_hint}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.path.insert(0, str(INIT))
    sys.exit(run(sys.argv[1:]))
