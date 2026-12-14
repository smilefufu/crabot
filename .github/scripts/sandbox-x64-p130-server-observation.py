"""Read-only observations of a failed server preparation in the isolated P130 guest."""
import os
from pathlib import Path
import subprocess
import time


def observe_preparation_server(root):
    units = {}
    properties = ('MainPID', 'ActiveState', 'SubState', 'Result', 'ExecMainStatus',
                  'NRestarts', 'ExecMainStartTimestampMonotonic', 'ActiveEnterTimestampMonotonic',
                  'MemoryCurrent', 'CPUUsageNSec')
    for role in ('anchor', 'server'):
        result = subprocess.run(['/usr/bin/systemctl', 'show', 'crabot-execution-' + role + '.service',
                                 '--property=' + ','.join(properties)], capture_output=True, timeout=5)
        fields = dict(line.split('=', 1) for line in result.stdout.decode().splitlines() if '=' in line)
        units[role] = {key: fields.get(key) for key in properties}
    facts = {'units': units, 'sample_monotonic_seconds': time.monotonic()}
    pids = {role: int(unit['MainPID'] or '0') for role, unit in units.items()}
    if min(pids.values()) < 2:
        return facts
    anchor = Path('/proc', str(pids['anchor']))
    server = Path('/proc', str(pids['server']))
    facts['anchor_program_confirmed'] = (anchor / 'exe').resolve(strict=True) == Path('/usr/bin/sleep')
    exe = (server / 'exe').resolve(strict=True)
    facts['server_program_bundled'] = exe.is_relative_to(root) and exe.name.startswith('python')
    facts['same_private_network'] = os.path.samefile(anchor / 'ns/net', server / 'ns/net') and not os.path.samefile(anchor / 'ns/net', '/proc/1/ns/net')
    facts['server_group_observation'] = {}
    rel = next((line[3:] for line in (server / 'cgroup').read_text().splitlines() if line.startswith('0::/')), None)
    if rel and rel.endswith('/crabot-execution-server.service'):
        group = Path('/sys/fs/cgroup' + rel)
        for name in ('memory.events', 'pids.events', 'cpu.stat'):
            lines = group.joinpath(name).read_text().splitlines()
            facts['server_group_observation'][name] = {k:int(v) for k,v in (s.split() for s in lines) if v.isdecimal()}
    if all(facts[k] for k in ('anchor_program_confirmed','server_program_bundled','same_private_network')):
        # Reuse only the installed, fixed authenticated read probe. Its output and key are never exported.
        began = time.monotonic()
        checked = subprocess.run(['/usr/bin/nsenter', '--net=' + str(anchor / 'ns/net'), '--',
                                  str(root / '.product-runtime/node/bin/node'), str(root / 'scripts/execution-server-ready.mjs'),
                                  str(pids['server']), '3000'], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                 stderr=subprocess.DEVNULL, timeout=5)
        facts['read_only_probe_after_failure'] = {'exit':checked.returncode,
                                                  'seconds':round(time.monotonic()-began,3)}
    return facts
