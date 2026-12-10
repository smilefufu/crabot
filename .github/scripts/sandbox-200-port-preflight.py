"""Candidate port-range observation in a disposable runner, not a production limit change."""
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import re
import resource
import socket
import sys
import time

assert os.geteuid() > 0 and sys.platform == 'linux'
root = Path(__file__).resolve().parents[2]
binding = json.loads(Path(__file__).with_name('sandbox-200-port-source.json').read_bytes())
for name, expected in binding['files'].items():
    assert hashlib.sha256((root / name).read_bytes()).hexdigest() == expected
main = (root / 'crabot-core/src/main.ts').read_text()
start = (root / 'scripts/start.mjs').read_text()
registry = (root / 'scripts/lib/system-registry.mjs').read_text()
web, = re.findall(r'const ADMIN_WEB_PORT = process.env.CRABOT_ADMIN_WEB_PORT \|\| String\((\d+) \+ PORT_OFFSET\)', main)
page, = re.findall(r'const TMP_PAGE_PORT = (\d+) \+ OFFSET', start)
assert "transport: 'ipc'" in main
assert 'entries.length > 99' in registry and 'port_offset > 9900' in registry
offsets = list(range(100, 20001, 100))
ports = {'admin': [int(web) + off for off in offsets], 'temporary_page': [int(page) + off for off in offsets]}
all_ports = [value for group in ports.values() for value in group]
assert len(offsets) == 200 and len(set(all_ports)) == 400 and all(1024 < value <= 65535 for value in all_ports)
soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
assert soft >= 512
started = time.monotonic()
with ExitStack() as cleanup:
    for value in all_ports:
        endpoint = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        cleanup.callback(endpoint.close)
        endpoint.bind(('127.0.0.1', value))
        endpoint.listen(1)
receipt = {'source_binding': binding, 'platform': sys.platform, 'ordinary_uid': os.geteuid(),
           'candidate_offsets': {'count': 200, 'minimum': 100, 'maximum': 20000, 'step': 100},
           'candidate_admin_ports': {'minimum': min(ports['admin']), 'maximum': max(ports['admin'])},
           'candidate_temporary_page_ports': {'minimum': min(ports['temporary_page']), 'maximum': max(ports['temporary_page'])},
           'actual_simultaneous_loopback_listeners': 400, 'all_listener_sockets_closed': True,
           'finite_elapsed_seconds': round(time.monotonic() - started, 6),
           'no_product_or_system_setting_changed': True, 'Core_transport_source_explicitly_IPC': True,
           'current_production_200_registration_accepted': False, 'actual_200_Core_started': False,
           'online_or_elastic_resource_qualification': False, 'custom_port_configuration_qualification': False}
destination = Path(sys.argv[1])
with destination.open('x') as output:
    json.dump(receipt, output, indent=2)
    output.write('\n')
print(json.dumps(receipt))
