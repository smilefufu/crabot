"""The fixed systemd receiver and the original guest Root exchange only their already accepted socket."""
import os
from pathlib import Path
import re
import select
import socket
import stat
import subprocess
import sys
import time

# Isolated Python (-I) omits the script directory. This is the verified initrd or the selected immutable release.
if __name__ == "__main__":
    sys.path.insert(0,str(Path(__file__).resolve().parent))
from macos_user_guest_handoff import receive_activated_host, transfer_activated_host
from macos_user_guest_session import _host_endpoint, _require, bind_original_guest

PLACE = Path("/run/crabot-mac-guest")
INIT = PLACE / "init"
HANDOFF = str(PLACE / "ingress" / "handoff.sock")
ACTIVATION = "crabot-mac-guest-vsock.socket"
TEMPLATE = "crabot-mac-guest-vsock@.service"
CONTROL = "crabot-execution.service"
CONTROL_GROUP = "/crabot.slice/crabot-execution.slice/crabot-execution-infrastructure.slice/" + CONTROL


def acceptor_name(name):
    return bool(re.fullmatch(r"crabot-mac-guest-vsock@[A-Za-z0-9_:\\x.\-]{1,150}\.service", name))


def installed_root(executable):
    qualified = re.fullmatch(r"(/opt/crabot-user-sandbox/releases/[0-9a-f]{64})/\.product-runtime/node/bin/node", executable)
    _require(qualified)
    return Path(qualified[1])


def _attributes(pid):
    proc = Path("/proc") / str(pid)
    text = (proc / "stat").read_bytes()
    _require(len(text) < 8192)
    fields = text.rsplit(b") ",1)[1].split()
    status = (proc / "status").read_text()
    _require(len(status) < 16384 and all(re.search(r"^"+k+r":\s+0\s+0\s+0\s+0$",status,re.M) for k in ("Uid","Gid"))
             and re.search(r"^NoNewPrivs:\s+1$",status,re.M))
    args = (proc / "cmdline").read_bytes()
    group = (proc / "cgroup").read_text()
    _require(0 < len(args) <= 8192 and args.endswith(bytes(1)) and len(group) < 1024 and group.startswith("0::/") and group.count("\n") == 1)
    return (pid,int(fields[1]),fields[19],(proc / "exe").readlink().as_posix(),tuple(os.fsdecode(s) for s in args[:-1].split(bytes(1))),group[3:-1])


def _unit(name):
    keys = ["Id","MainPID","SubState","LoadState","ControlGroup","FragmentPath","DropInPaths","NeedDaemonReload","InvocationID","TriggeredBy","Accept","Listen"]
    completed = subprocess.run(["/usr/bin/systemctl","--system","--no-pager","--no-ask-password","show",name,*["--property="+key for key in keys]],
        cwd="/",env={"PATH":"/usr/bin:/bin","LANG":"C","SYSTEMD_COLORS":"0"},stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,timeout=1,check=True)
    _require(len(completed.stdout) <= 8192)
    result = dict(line.split("=",1) for line in completed.stdout.decode("utf-8").splitlines())
    _require(result["Id"] == name and result["LoadState"] == "loaded" and not result["DropInPaths"] and result["NeedDaemonReload"] == "no"
             and re.fullmatch(r"[0-9a-f]{32}",result["InvocationID"]))
    return result


def _secure_file(file):
    _require(file.is_absolute() and file.resolve(strict=True) == file)
    for path in [file, *file.parents]:
        s = path.lstat()
        _require(s.st_uid == 0 and not s.st_mode & 0o022 and (stat.S_ISREG(s.st_mode) and s.st_nlink == 1 if path == file else stat.S_ISDIR(s.st_mode)))


def _control_parent(pid):
    original = _attributes(pid)
    _, parent, _, executable, args, group = original
    root = installed_root(executable)
    _require(parent == 1 and args == (executable,str(root / "scripts/execution-service.mjs"),"user-base") and group == CONTROL_GROUP)
    actual = _unit(CONTROL)
    _require(actual["MainPID"] == str(pid) and actual["ControlGroup"] == group and actual["FragmentPath"] == "/etc/systemd/system/"+CONTROL)
    _secure_file(Path(actual["FragmentPath"]))
    _require(_attributes(pid) == original)
    return original, actual["InvocationID"]


def _same_parent(original):
    return os.getppid() == original[0][0] and _attributes(original[0][0]) == original[0]


def _require_sender(pid):
    original = _attributes(pid)
    _, parent, _, executable, args, group = original
    name = group.rsplit("/",1)[1]
    _require(acceptor_name(name) and parent == 1 and executable == os.path.realpath("/usr/bin/python3")
             and args == ("/usr/bin/python3","-I","-B",str(INIT / Path(__file__).name),"accept"))
    actual = _unit(name)
    _require(actual["MainPID"] == str(pid) and actual["ControlGroup"] == group and actual["FragmentPath"] == "/run/systemd/system/"+TEMPLATE
             and ACTIVATION in actual["TriggeredBy"].split())
    active = _unit(ACTIVATION)
    _require(active["FragmentPath"] == "/run/systemd/system/"+ACTIVATION and active["SubState"] == "listening" and active["Accept"] == "yes")
    for unit in (TEMPLATE,ACTIVATION):
        fragment = Path("/run/systemd/system") / unit
        _secure_file(fragment)
        _secure_file(INIT / unit)
        _require(fragment.stat().st_size <= 4096 and fragment.read_bytes() == (INIT / unit).read_bytes())
    _require(_attributes(pid) == original)
    return (original,actual["InvocationID"],active["InvocationID"])


def _require_receiver(pid):
    original = _attributes(pid)
    _, parent, _, executable, args, group = original
    root = _control_parent(parent)
    selected = installed_root(root[0][3]) / "scripts/lib" / Path(__file__).name
    _require(executable == os.path.realpath("/usr/bin/python3") and group == CONTROL_GROUP
             and args == ("/usr/bin/python3","-I","-B",str(selected),"ingress"))
    for name in (Path(__file__).name,"macos_user_guest_handoff.py","macos_user_guest_session.py"):
        a,b = selected.with_name(name),INIT / name
        _secure_file(a); _secure_file(b)
        _require(a.stat().st_size <= 65536 and a.read_bytes() == b.read_bytes())
    _require(_attributes(pid) == original)
    return original,root


def original(check):
    prior = None
    def current(pid):
        nonlocal prior
        value = check(pid)
        if prior is None: prior = value
        return prior == value
    return current


def accept():
    _require_sender(os.getpid())
    physical = socket.socket(fileno=os.dup(0))
    with physical, socket.socket(socket.AF_UNIX,socket.SOCK_SEQPACKET) as link:
        _require(_host_endpoint(physical))
        limit = time.monotonic()+5
        while True:
            try:
                link.connect(HANDOFF)
                break
            except FileNotFoundError:
                remaining = limit - time.monotonic()
                _require(remaining > 0)
                time.sleep(min(0.025, remaining))
        transfer_activated_host(physical,link,original(_require_receiver))


def bridge(physical, root):
    _require(_same_parent(root))
    physical.setblocking(False)
    os.set_blocking(0, False)
    os.set_blocking(1, False)
    guest_fd = physical.fileno()
    to_root = bytearray()
    to_host = bytearray()
    while _same_parent(root):
        reads = ([] if to_root else [guest_fd]) + ([] if to_host else [0])
        writes = ([1] if to_root else []) + ([guest_fd] if to_host else [])
        readable,writable,_ = select.select(reads,writes,[],1)
        for fd in readable:
            body = os.read(fd,32768)
            if not body: return
            (to_root if fd == guest_fd else to_host).extend(body)
        for fd in writable:
            body = to_root if fd == 1 else to_host
            written = os.write(fd,body)
            _require(written > 0)
            del body[:written]


def ingress():
    root = _control_parent(os.getppid())
    _require_receiver(os.getpid())
    with socket.socket(socket.AF_UNIX,socket.SOCK_SEQPACKET) as listener:
        # The private tmpfs path belongs only to this original boot. A residual socket is unknown.
        listener.bind(HANDOFF)
        os.chmod(HANDOFF,0o600)
        listener.listen(1)
        while _same_parent(root):
            ready,_,_ = select.select([listener,0],[],[],1)
            if 0 in ready: raise ValueError("Original Root closed or premature bytes")
            if listener in ready: break
        _require(_same_parent(root))
        link,_ = listener.accept()
        with receive_activated_host(link,original(_require_sender)) as physical:
            identity,boot = bind_original_guest(physical,lambda: _same_parent(root))
            body = (identity["vm_id"]+" "+boot+"\n").encode("ascii")
            _require(os.write(3,body) == len(body))
            os.close(3)
            bridge(physical,root)


if __name__ == "__main__":
    try:
        _require(sys.platform == "linux" and os.getuid() == os.geteuid() == 0 and len(sys.argv)==2)
        if sys.argv[1] == "accept": accept()
        elif sys.argv[1] == "ingress": ingress()
        else: raise ValueError("Invalid role")
    except (OSError,ValueError,subprocess.SubprocessError):
        sys.exit("Private guest connection or original local service could not be verified.")
