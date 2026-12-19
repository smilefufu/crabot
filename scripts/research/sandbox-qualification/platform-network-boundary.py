"""Finite namespace/UID primitive qualification. No engine, business API or host changes."""
import http.server
import json
import os
from pathlib import Path
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
import urllib.request

ROOT = Path('/var/lib/crabot-qualification')


def guard():
    assert os.geteuid() == 0
    assert (ROOT / '.guest-authorization').read_text() == 'crabot-sandbox-qualification-phase1\n' + Path('/etc/machine-id').read_text().strip() + '\n'
    assert Path(__file__).resolve().parent.parent == ROOT


def server(directory, port):
    guard()
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200); self.end_headers(); self.wfile.write(b'qualification-only')
        def log_message(self, *_args):
            pass
    httpd = http.server.ThreadingHTTPServer(('127.0.0.1', port), Handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True); thread.start()
    channel = socket.socket(socket.AF_UNIX)
    channel.bind(str(directory / 'peer.sock')); os.chmod(directory / 'peer.sock', 0o666); channel.listen(4)
    def peer():
        while True:
            conn, _ = channel.accept()
            with conn:
                pid, uid, _gid = struct.unpack('3i', conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
                conn.sendall(json.dumps({'uid': uid, 'pid': pid}).encode())
    threading.Thread(target=peer, daemon=True).start()
    group = Path('/sys/fs/cgroup') / Path('/proc/self/cgroup').read_text().strip()[4:]
    ready = {'port': httpd.server_port, 'pid': os.getpid(), 'netns': os.readlink('/proc/self/ns/net'),
             'internal_http': urllib.request.build_opener(urllib.request.ProxyHandler({})).open('http://127.0.0.1:' + str(httpd.server_port), timeout=2).read() == b'qualification-only',
             'budget': {name: (group / name).read_text().strip() for name in ('memory.max', 'memory.swap.max', 'pids.max', 'cpu.max')}}
    with (directory / 'ready.tmp').open('x') as stream: json.dump(ready, stream)
    (directory / 'ready.tmp').rename(directory / 'ready.json')
    signal.signal(signal.SIGTERM, lambda *_args: sys.exit(0))
    signal.pause()


def client(directory, port):
    result = {'uid': os.getuid()}
    try:
        data = urllib.request.build_opener(urllib.request.ProxyHandler({})).open('http://127.0.0.1:' + str(port), timeout=1).read(128)
        result['http_reachable'] = data == b'qualification-only'
    except OSError:
        result['http_reachable'] = False
    with socket.socket(socket.AF_UNIX) as conn:
        conn.settimeout(2); conn.connect(str(directory / 'peer.sock'))
        credentials = json.loads(conn.recv(1024))
    result['unix_kernel_peer'] = credentials == {'uid': os.getuid(), 'pid': os.getpid()}
    print(json.dumps(result))


def main():
    guard()
    target = Path(__file__).parent
    report = {'scope': 'synthetic_loopback_and_kernel_peer_only', 'engine_started': False, 'public_uplink_tested': False,
              'boot': Path('/proc/sys/kernel/random/boot_id').read_text().strip(), 'cases': {}}
    host_netns = os.readlink('/proc/self/ns/net')
    forward_before = Path('/proc/sys/net/ipv4/ip_forward').read_text()
    for name, private in [('host', False), ('private', True)]:
        directory = target / name; directory.mkdir(mode=0o755)
        unit = 'cq-network-boundary-' + name + '-20261125'
        # Reserve an unused host port so unrelated listeners cannot invalidate the negative control.
        reservation = socket.socket(); reservation.bind(('127.0.0.1', 0)); port = reservation.getsockname()[1]
        if not private: reservation.close()
        try:
            subprocess.run(['systemd-run', '--quiet', '--collect', '--unit=' + unit, '--property=PrivateNetwork=' + ('yes' if private else 'no'),
                            '--property=MemoryMax=64M', '--property=MemorySwapMax=0', '--property=TasksMax=32', '--property=CPUQuota=25%',
                            '--property=RuntimeMaxSec=30', '--property=TimeoutStopSec=3', '/usr/bin/python3', str(Path(__file__)), 'server', str(directory), str(port)], check=True, timeout=5)
            for _ in range(100):
                if (directory / 'ready.json').exists(): break
                time.sleep(.05)
            ready = json.loads((directory / 'ready.json').read_text())
            result = subprocess.check_output(['/usr/bin/setpriv', '--reuid=62002', '--regid=62002', '--clear-groups',
                                              '/usr/bin/python3', str(Path(__file__)), 'client', str(directory), str(port)], timeout=5)
            result = json.loads(result)
            assert ready['internal_http'] and result['unix_kernel_peer']
            assert result['http_reachable'] is (not private)
            assert (ready['netns'] != host_netns) is private
            report['cases'][name] = {'internal_http': True, 'host_uid_http_reachable': result['http_reachable'],
                                     'unix_kernel_peer': result['unix_kernel_peer'], 'namespace_private': private, 'budget': ready['budget']}
        finally:
            reservation.close()
            subprocess.run(['systemctl', 'stop', unit + '.service'], check=False, timeout=5, capture_output=True)
        state = subprocess.run(['systemctl', 'show', unit + '.service', '--property=MainPID', '--property=ActiveState'], capture_output=True, text=True).stdout
        assert 'MainPID=0' in state and 'ActiveState=inactive' in state
        report['cases'][name]['unit_stopped'] = True
    assert Path('/proc/sys/net/ipv4/ip_forward').read_text() == forward_before
    report['host_forward_unchanged'] = True
    with (target / 'report.json').open('x') as stream: json.dump(report, stream, indent=2)
    print(json.dumps({'passed': True, 'host_loopback_cross_uid': True, 'private_loopback_blocked': True, 'unix_peer_preserved': True}))


if __name__ == '__main__':
    if len(sys.argv) > 1 and sys.argv[1] == 'client': client(Path(sys.argv[2]), int(sys.argv[3]))
    elif len(sys.argv) > 1 and sys.argv[1] == 'server': server(Path(sys.argv[2]), int(sys.argv[3]))
    else: main()
