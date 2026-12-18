"""Disposable VM only: private management namespace plus bounded userspace uplink.
No engine, product service, host forwarding, firewall or business-data changes.
"""
from pathlib import Path
import hashlib
import array
import ctypes
import fcntl
import struct
import json
import os
import select
import signal
import socket
import subprocess
import sys
import time

ROOT = Path('/var/lib/crabot-qualification')
TARGET = ROOT / 'network-egress-20261126e'
PREFIX = 'cqegress20261126e'
ENV = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C'}
DIGEST = '674e84649eeeac9603449c4f2b6e104531341dc2c720c70276029c62ace17a02'


def guard():
    assert os.geteuid() == 0 and Path(__file__).parent == TARGET
    assert (ROOT / '.guest-authorization').read_text() == 'crabot-sandbox-qualification-phase1\n7b3bb9e4d16b48a98c6980471dfea91f\n'


def run(args, timeout=6):
    result = subprocess.run(args, env=ENV, cwd='/', capture_output=True, text=True, timeout=timeout)
    assert len(result.stdout) + len(result.stderr) < 16384
    if result.returncode:
        raise RuntimeError('fixed_command_failed:' + args[0] + ':' + result.stderr[-2048:])
    return result.stdout.strip()


def facts(unit):
    properties = ['Id', 'LoadState', 'Transient', 'InvocationID', 'FragmentPath', 'ControlGroup', 'MainPID', 'Job', 'ActiveState', 'SubState']
    value = dict(line.split('=', 1) for line in run(['/usr/bin/systemctl', 'show', unit, *['--property=' + name for name in properties]]).splitlines())
    assert set(value) == set(properties) and value['Id'] == unit
    return value


def server():
    guard()
    port4, port6 = map(int, sys.argv[2:4])
    sockets = []
    for family, address in [(socket.AF_INET, ('127.0.0.1', port4)), (socket.AF_INET6, ('::1', port6))]:
        listener = socket.socket(family)
        if family == socket.AF_INET6:
            listener.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
        listener.bind(address); listener.listen(4); sockets.append(listener)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    while True:
        for listener in select.select(sockets, [], [], 2)[0]:
            conn, _ = listener.accept()
            with conn:
                conn.settimeout(2); data = conn.recv(1024)
                if data.startswith(b'GET /probe '):
                    conn.sendall(b'HTTP/1.1 200 OK\r\nContent-Length: 25\r\nConnection: close\r\n\r\nprivate-namespace-marker\n')


CLIENT = r'''
import socket,json,os,sys
result={'uid':os.getuid(),'netns':os.readlink('/proc/self/ns/net'),'reachable':{}}
for name,family,host,port,direct in json.loads(sys.argv[1]):
 s=socket.socket(family);s.settimeout(1)
 if direct:s.setsockopt(socket.SOL_SOCKET,socket.SO_DONTROUTE,1)
 try:
  s.connect((host,port));s.sendall(b'GET /probe HTTP/1.1\r\nHost: qualification.invalid\r\nConnection: close\r\n\r\n')
  result['reachable'][name]=b'private-namespace-marker' in s.recv(512)
 except OSError:result['reachable'][name]=False
 finally:s.close()
print(json.dumps(result))
'''
DNS_TLS = r'''
import socket,struct,ssl,json,os
query=struct.pack('!6H',0x713b,0x0100,1,0,0,0)+b'\x07example\x03com\x00'+struct.pack('!2H',1,1)
s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);s.settimeout(4);s.sendto(query,('10.0.2.3',53));data,peer=s.recvfrom(4096);s.close()
id,flags,qd,an,ns,ar=struct.unpack('!6H',data[:12]);assert id==0x713b and flags&0x8000 and not flags&15 and qd==1 and an<=128 and peer[0]=='10.0.2.3'
def skip(offset):
 for _ in range(128):
  value=data[offset]
  if value&0xc0==0xc0:return offset+2
  assert value<=63;offset+=1
  if value==0:return offset
  offset+=value
 raise AssertionError('dns_name_bound')
offset=skip(12)+4;ips=[]
for _ in range(an):
 offset=skip(offset);kind,cls,ttl,size=struct.unpack('!HHIH',data[offset:offset+10]);offset+=10
 if kind==1 and cls==1 and size==4:ips.append(socket.inet_ntoa(data[offset:offset+4]))
 offset+=size;assert offset<=len(data)
assert ips
context=ssl.create_default_context()
with socket.create_connection((ips[0],443),timeout=6) as stream:
 with context.wrap_socket(stream,server_hostname='example.com') as tls:
  tls.sendall(b'HEAD / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n');reply=tls.recv(1024);assert reply.startswith(b'HTTP/1.')
  result={'uid':os.getuid(),'netns':os.readlink('/proc/self/ns/net'),'dns_proxy':peer[0],'answers':len(ips),'tls':tls.version(),'http_status':reply.split(b'\r\n',1)[0].decode()}
print(json.dumps(result))
'''


def bootstrap_uplink():
    guard()
    keeper_pid = int(sys.argv[2]); assert keeper_pid > 1
    keeper_path = Path('/proc') / str(keeper_pid)
    assert keeper_path.stat().st_uid == 0
    assert (keeper_path / 'cgroup').read_text().strip() == '0::/' + PREFIX + '.slice/' + PREFIX + '-keeper.service'
    original = (keeper_path / 'stat').read_text().rsplit(')', 1)[1].split()[19]
    namespace = os.open(str(keeper_path / 'ns/net'), os.O_RDONLY | os.O_CLOEXEC)
    namespace_inode = os.fstat(namespace).st_ino
    left, right = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET); left.settimeout(5)
    child = os.fork()
    if child == 0:
        try:
            left.close(); os.setns(namespace, os.CLONE_NEWNET)
            tap = os.open('/dev/net/tun', os.O_RDWR | os.O_CLOEXEC)
            fcntl.ioctl(tap, 0x400454ca, struct.pack('16sH22x', b'tap0', 0x1002))
            run(['/usr/sbin/ip', 'link', 'set', 'lo', 'up'])
            run(['/usr/sbin/ip', 'addr', 'add', '10.0.2.100/24', 'dev', 'tap0'])
            run(['/usr/sbin/ip', 'link', 'set', 'tap0', 'mtu', '1500', 'up'])
            run(['/usr/sbin/ip', 'route', 'add', 'default', 'via', '10.0.2.2', 'dev', 'tap0'])
            right.sendmsg([b't'], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', [tap]))])
            os._exit(0)
        except Exception:
            os._exit(1)
    right.close()
    data, control, flags, _ = left.recvmsg(1, socket.CMSG_SPACE(array.array('i').itemsize))
    assert data == b't' and flags == 0 and len(control) == 1 and control[0][:2] == (socket.SOL_SOCKET, socket.SCM_RIGHTS)
    descriptors = array.array('i'); descriptors.frombytes(control[0][2]); assert len(descriptors) == 1
    tap = descriptors[0]; assert os.waitpid(child, 0) == (child, 0)
    assert (keeper_path / 'stat').read_text().rsplit(')', 1)[1].split()[19] == original
    assert os.stat(keeper_path / 'ns/net').st_ino == namespace_inode
    left.close(); os.close(namespace)
    binary = os.open(TARGET / 'slirp4netns', os.O_RDONLY | os.O_NOFOLLOW)
    os.set_inheritable(tap, True)
    libc = ctypes.CDLL(None, use_errno=True)
    maximum = int(Path('/proc/sys/kernel/cap_last_cap').read_text()); assert 0 < maximum < 128
    for capability in range(maximum + 1): assert libc.prctl(24, capability, 0, 0, 0) == 0
    assert libc.prctl(47, 4, 0, 0, 0) == 0
    assert libc.prctl(8, 0, 0, 0, 0) == 0
    assert libc.prctl(38, 1, 0, 0, 0) == 0
    os.setgroups([]); os.setgid(62003); os.setuid(62003)
    assert os.getuid() == os.geteuid() == 62003
    os.execve(binary, ['slirp4netns', '--netns-type=tapfd', '--disable-host-loopback', '--enable-seccomp', str(tap)], ENV)


def main():
    guard()
    assert Path('/proc/self/cgroup').read_text().strip() == '0::/' + PREFIX + '.slice/' + PREFIX + '-driver.service'
    assert Path('/sys/fs/cgroup/' + PREFIX + '.slice/memory.max').read_text().strip() == '536870912'
    binary = TARGET / 'slirp4netns'; assert hashlib.sha256(binary.read_bytes()).hexdigest() == DIGEST
    host_ns = os.readlink('/proc/self/ns/net')
    forwarding = {name: (Path('/proc/sys') / name).read_text() for name in ['net/ipv4/ip_forward', 'net/ipv6/conf/all/forwarding']}
    report = {'scope': 'private_namespace_and_uplink_primitives_only', 'engine_started': False, 'product_service_qualified': False,
              'forwarding_before': forwarding, 'public_ipv6_uplink_tested': False, 'boot': Path('/proc/sys/kernel/random/boot_id').read_text().strip(), 'checks': [], 'units': []}
    live, reservations = [], []

    def start(suffix, memory, command, extra=()):
        unit = PREFIX + '-' + suffix + '.service'
        run(['/usr/bin/systemd-run', '--quiet', '--no-block', '--unit=' + unit, '--slice=' + PREFIX + '.slice',
             '--property=Type=exec', '--property=RemainAfterExit=yes', '--property=Restart=no', '--property=CollectMode=inactive-or-failed',
             '--property=MemoryMax=' + str(memory), '--property=MemorySwapMax=0', '--property=TasksMax=16', '--property=CPUQuota=25%',
             '--property=NoNewPrivileges=yes', '--property=RuntimeMaxSec=90s', '--property=TimeoutStopSec=2s', '--property=LimitFSIZE=1M',
             '--property=StandardOutput=null', '--property=StandardError=append:' + str(TARGET / (suffix + '.err')),
             *extra, '--', *command])
        deadline = time.monotonic() + 5
        while True:
            current = facts(unit)
            if current['LoadState'] == 'loaded' and int(current['MainPID']) > 1 and current['SubState'] == 'running' and current['Job'] == '':
                assert current['Transient'] == 'yes' and current['FragmentPath'] == '/run/systemd/transient/' + unit and current['Job'] == ''
                current['start_ticks'] = Path('/proc/' + current['MainPID'] + '/stat').read_text().rsplit(')', 1)[1].split()[19]
                live.append(current); report['units'].append(dict(current)); return current
            assert time.monotonic() < deadline, 'fixed_unit_did_not_start:' + suffix
            time.sleep(.05)

    def stop(original):
        unit, group = original['Id'], original['ControlGroup']
        value = facts(unit)
        assert value['LoadState'] == 'loaded' and value['InvocationID'] == original['InvocationID'] and value['Job'] == ''
        run(['/usr/bin/systemctl', 'stop', unit])
        if value['ActiveState'] == 'failed': run(['/usr/bin/systemctl', 'reset-failed', unit])
        deadline = time.monotonic() + 5
        paths = ['/sys/fs/cgroup' + group, '/run/systemd/transient/' + unit, '/run/systemd/transient/' + unit + '.d', '/run/systemd/system.control/' + unit + '.d']
        while any(Path(file).exists() for file in paths):
            assert time.monotonic() < deadline, 'original_unit_not_retired:' + unit
            time.sleep(.05)
        live.remove(original)

    def client(uid, destinations, private=False):
        command = ['/usr/bin/setpriv', '--reuid=' + str(uid), '--regid=' + str(uid), '--clear-groups', '--', '/usr/bin/python3', '-c', CLIENT, json.dumps(destinations)]
        if private: command = ['/usr/bin/nsenter', '--target', keeper['MainPID'], '--net', '--', *command]
        return json.loads(run(command, 10))

    try:
        for family, address in [(socket.AF_INET, ('127.0.0.1', 28121)), (socket.AF_INET6, ('::1', 28122))]:
            handle = socket.socket(family)
            if family == socket.AF_INET6: handle.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
            handle.bind(address); reservations.append(handle)
        keeper = start('keeper', 16 * 1048576, ['/usr/bin/sleep', '85'], ['--property=PrivateNetwork=yes', '--property=CapabilityBoundingSet='])
        private_ns = os.readlink('/proc/' + keeper['MainPID'] + '/ns/net'); assert private_ns != host_ns
        # The fixed setup child configures only this namespace. The parser receives an FD after permanent UID/capability drop.
        resolv = Path('/etc/resolv.conf').read_bytes(); assert 0 < len(resolv) < 16384
        (TARGET / 'etc').mkdir(mode=0o755)
        with (TARGET / 'etc/resolv.conf').open('xb') as output: output.write(resolv)
        (TARGET / 'etc/resolv.conf').chmod(0o444); (TARGET / 'etc').chmod(0o555)
        (TARGET / 'empty-run').mkdir(mode=0o555)
        uplink = start('uplink', 64 * 1048576, ['/usr/bin/python3', str(Path(__file__)), 'bootstrap', keeper['MainPID']],
                       ['--property=CapabilityBoundingSet=CAP_SYS_ADMIN CAP_NET_ADMIN CAP_SETUID CAP_SETGID CAP_SETPCAP CAP_SYS_CHROOT',
                        '--property=BindsTo=' + keeper['Id'], '--property=After=' + keeper['Id'],
                        '--property=ProtectSystem=strict', '--property=ProtectHome=yes', '--property=PrivateTmp=yes',
                        '--property=BindReadOnlyPaths=' + str(TARGET / 'etc') + ':/etc ' + str(TARGET / 'empty-run') + ':/run'])
        deadline = time.monotonic() + 5
        while True:
            info = dict(line.split(':', 1) for line in Path('/proc/' + uplink['MainPID'] + '/status').read_text().splitlines() if ':' in line)
            if all(info[key].strip() == '0000000000000000' for key in ('CapEff','CapBnd','CapPrm','CapInh')) and info['Uid'].split() == ['62003']*4 and info['Gid'].split() == ['62003']*4 and not info['Groups'].strip() and info['NoNewPrivs'].strip() == '1' and info['Seccomp'].strip() == '2': break
            assert time.monotonic() < deadline, 'uplink_hardening_not_ready'
            time.sleep(.05)
        assert os.readlink('/proc/' + uplink['MainPID'] + '/ns/net') == host_ns
        assert os.readlink('/proc/' + uplink['MainPID'] + '/ns/mnt') != os.readlink('/proc/self/ns/mnt')
        report['uplink_hardening'] = {key: info[key].strip() for key in ['Uid', 'Gid', 'Groups', 'CapEff', 'CapBnd', 'CapPrm', 'CapInh', 'NoNewPrivs', 'Seccomp']}
        assert os.statvfs('/proc/' + uplink['MainPID'] + '/root/etc').f_flag & os.ST_RDONLY
        private_run = '/proc/' + uplink['MainPID'] + '/root/run'
        visible = os.stat(private_run); source = os.stat(TARGET / 'empty-run')
        assert (visible.st_dev, visible.st_ino) == (source.st_dev, source.st_ino)
        assert visible.st_ino != os.stat('/run').st_ino
        assert os.statvfs(private_run).f_flag & os.ST_RDONLY
        management_sockets = ['/run/docker.sock', '/var/run/docker.sock', '/run/containerd/containerd.sock', '/run/systemd/private', '/run/dbus/system_bus_socket']
        report['host_management_socket_controls'] = {name: os.path.lexists(name) for name in management_sockets}
        assert any(report['host_management_socket_controls'].values())
        assert all(not os.path.lexists('/proc/' + uplink['MainPID'] + '/root' + name) for name in management_sockets)
        report['uplink_filesystem'] = {'run_is_private_readonly_binding': True, 'host_management_sockets_absent': True,
                                       'run_entries': os.listdir(private_run)[:32]}
        private_server = start('private', 32 * 1048576, ['/usr/bin/python3', str(Path(__file__)), 'server', '28121', '28122'],
                               ['--property=PrivateNetwork=yes', '--property=JoinsNamespaceOf=' + keeper['Id'], '--property=BindsTo=' + keeper['Id'], '--property=After=' + keeper['Id'], '--property=CapabilityBoundingSet='])
        host_server = start('host', 32 * 1048576, ['/usr/bin/python3', str(Path(__file__)), 'server', '28125', '28126'], ['--property=CapabilityBoundingSet='])
        assert os.readlink('/proc/' + private_server['MainPID'] + '/ns/net') == private_ns
        destinations = [['private4', socket.AF_INET, '127.0.0.1', 28121, False], ['private6', socket.AF_INET6, '::1', 28122, False],
                        ['host4', socket.AF_INET, '127.0.0.1', 28125, False], ['host6', socket.AF_INET6, '::1', 28126, False]]
        time.sleep(.1)
        for uid in (62001, 62002):
            value = client(uid, destinations); assert value['reachable'] == {'private4': False, 'private6': False, 'host4': True, 'host6': True}
            report.setdefault('host_uid_probes', []).append(value)
        report['checks'].append('two_host_UIDs_reach_host_loopback_positive_controls_but_not_private_IPv4_or_IPv6_management_loopback')
        internal = client(62002, destinations[:2] + [['host_alias', socket.AF_INET, '10.0.2.2', 28125, False]], True)
        assert internal['netns'] == private_ns and internal['reachable'] == {'private4': True, 'private6': True, 'host_alias': False}
        report['checks'].append('private_control_traffic_works_and_userspace_uplink_does_not_expose_host_loopback_alias')
        report['external'] = json.loads(run(['/usr/bin/nsenter', '--target', keeper['MainPID'], '--net', '--', '/usr/bin/setpriv', '--reuid=62002', '--regid=62002', '--clear-groups', '--', '/usr/bin/python3', '-c', DNS_TLS], 18))
        assert report['external']['uid'] == 62002 and report['external']['netns'] == private_ns
        report['checks'].append('private_namespace_resolves_through_its_DNS_proxy_and_performs_certificate_verified_public_TLS_without_host_forwarding')
        stop(uplink)
        dns_failed = run(['/usr/bin/nsenter', '--target', keeper['MainPID'], '--net', '--', '/usr/bin/python3', '-c',
                          "import socket; s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM); s.settimeout(2)\ntry:\n s.sendto(bytes.fromhex('713b01000001000000000000076578616d706c6503636f6d0000010001'),('10.0.2.3',53)); s.recvfrom(512); print('unexpected_response')\nexcept OSError: print('unreachable')"], 4)
        assert dns_failed == 'unreachable'
        local = client(62002, destinations[:2], True); assert all(local['reachable'].values())
        assert not client(62001, destinations[:2])['reachable']['private4']
        report['checks'].append('uplink_failure_keeps_private_local_management_usable_and_does_not_fall_back_to_host_exposure')
        assert all((Path('/proc/sys') / key).read_text() == value for key, value in forwarding.items())
        report['host_forwarding_unchanged'] = True
        report['checks'].append('host_IPv4_and_IPv6_forwarding_settings_are_unchanged')
    except Exception as error:
        report['failure'] = {'type': type(error).__name__, 'message': str(error)[-2048:]}
        raise
    finally:
        for original in list(reversed(live)):
            try: stop(original)
            except Exception as error: report.setdefault('cleanup_errors', []).append({'unit': original['Id'], 'type': type(error).__name__})
        for handle in reservations: handle.close()
        report['forwarding_after'] = {key: (Path('/proc/sys') / key).read_text() for key in forwarding}
        with (TARGET / 'report.json').open('x') as output: json.dump(report, output, indent=2)
        print(json.dumps({'checks': report['checks'], 'failure': report.get('failure'), 'cleanup_errors': report.get('cleanup_errors')}))


if __name__ == '__main__':
    if len(sys.argv) > 1 and sys.argv[1] == 'server': server()
    elif len(sys.argv) > 1 and sys.argv[1] == 'bootstrap': bootstrap_uplink()
    else: main()
