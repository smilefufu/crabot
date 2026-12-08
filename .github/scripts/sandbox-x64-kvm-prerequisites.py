"""Check native installation prerequisites in a disposable KVM guest, without a product package."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

IMAGE_SHA256 = "d80fe50055e780901549d0dfab203551d79e31cb0fa9ac2b4d45efa1e8a51052"
GUEST_SOURCE = r'''import json
import os
from pathlib import Path
import stat
import subprocess
import time
import traceback

def emit(label, value):
    with open("/dev/ttyS0", "w") as output:
        output.write(label + " " + json.dumps(value, sort_keys=True) + "\n")
        output.flush()

def run(*arguments, timeout=15, check=True, env=None):
    return subprocess.run(arguments, capture_output=True, text=True, check=check, timeout=timeout, env=env)

step = "native_kernel"
try:
    assert os.geteuid() == 0 and os.uname().machine == "x86_64"
    assert Path("/proc/1/comm").read_text().strip() == "systemd"
    assert os.readlink("/proc/self/ns/mnt") == os.readlink("/proc/1/ns/mnt")
    assert os.cpu_count() == 4
    memory = int(next(line.split()[1] for line in Path("/proc/meminfo").read_text().splitlines()
                      if line.startswith("MemTotal:"))) * 1024
    assert memory > 10 * 1024**3
    assert {"cpu", "memory", "pids"} <= set(Path("/sys/fs/cgroup/cgroup.controllers").read_text().split())
    assert Path("/sys/module/apparmor/parameters/enabled").read_text().strip() == "Y"
    assert not any(p.exists() for p in (Path("/opt/crabot"), Path("/etc/crabot"), Path("/var/lib/crabot-execution")))
    environment = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C.UTF-8", "DEBIAN_FRONTEND": "noninteractive"}
    started = time.monotonic()
    step = "apt_update"
    run("/usr/bin/apt-get", "update", "-qq", timeout=180, env=environment)
    step = "apt_install"
    run("/usr/bin/apt-get", "install", "-y", "--no-install-recommends", "apparmor", "iproute2", "iptables",
        "logrotate", "ca-certificates", timeout=180, env=environment)
    package_seconds = round(time.monotonic() - started, 3)
    paths = ["/usr/bin/systemctl", "/usr/bin/busctl", "/usr/bin/sleep", "/usr/bin/getent", "/usr/bin/mount",
             "/usr/sbin/useradd", "/usr/sbin/apparmor_parser", "/usr/sbin/ip", "/usr/bin/aa-exec"]
    tools = []
    for name in paths:
        step = "fixed_tool:" + name
        target = Path(name).resolve(strict=True)
        info = target.stat()
        assert stat.S_ISREG(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022
        assert os.access(target, os.X_OK)
        tools.append({"path": name, "resolved_path": str(target), "uid": info.st_uid,
                      "mode": oct(stat.S_IMODE(info.st_mode))})
    assert Path("/etc/logrotate.d").is_dir()
    directory = Path("/var/lib/crabot-native-prerequisite-probe")
    directory.mkdir(mode=0o700)
    allowed, denied = directory / "allowed", directory / "denied"
    allowed.write_text("native-app-armor-allowed\n")
    denied.write_text("native-app-armor-denied\n")
    profile = directory / "probe.apparmor"
    profile.write_text("#include <tunables/global>\n"
                       "profile cq-native-x64-preflight flags=(attach_disconnected,mediate_deleted) {\n"
                       "  #include <abstractions/base>\n"
                       "  /usr/bin/cat rix,\n"
                       "  " + str(allowed) + " r,\n"
                       "  deny " + str(denied) + " r,\n}\n")
    loaded = False
    try:
        step = "apparmor_load"
        run("/usr/sbin/apparmor_parser", "-r", str(profile))
        loaded = True
        assert "cq-native-x64-preflight (enforce)" in Path("/sys/kernel/security/apparmor/profiles").read_text().splitlines()
        step = "apparmor_allowed_read"
        positive = run("/usr/bin/aa-exec", "-p", "cq-native-x64-preflight", "--", "/usr/bin/cat", str(allowed))
        assert positive.stdout == allowed.read_text()
        step = "apparmor_denied_read"
        negative = run("/usr/bin/aa-exec", "-p", "cq-native-x64-preflight", "--", "/usr/bin/cat", str(denied), check=False)
        assert negative.returncode != 0 and not negative.stdout and "Permission denied" in negative.stderr
    finally:
        if loaded:
            run("/usr/sbin/apparmor_parser", "-R", str(profile))
    step = "cleanup"
    assert "cq-native-x64-preflight (enforce)" not in Path("/sys/kernel/security/apparmor/profiles").read_text().splitlines()
    for entry in directory.iterdir():
        entry.unlink()
    directory.rmdir()
    package_versions = run("/usr/bin/dpkg-query", "-W", "-f=${Package}=${Version}\n", "apparmor", "iproute2", "iptables", "logrotate").stdout.splitlines()
    emit("CRABOT_NATIVE_PREREQUISITES", {"architecture": os.uname().machine, "kernel": os.uname().release,
         "boot_id": Path("/proc/sys/kernel/random/boot_id").read_text().strip(), "logical_cpus": os.cpu_count(),
         "memory_total_bytes": memory, "systemd_pid1": True, "same_mount_namespace_as_pid1": True,
         "cgroup_v2": True, "apparmor_enforced_allow_and_deny": True, "temporary_profile_removed": True,
         "official_apt_prepare_seconds": package_seconds, "package_versions": package_versions, "fixed_tools": tools,
         "guest_github_credentials": False, "product_installed": False})
except BaseException as error:
    detail = getattr(error, "stderr", None) or ""
    if isinstance(detail, bytes):
        detail = detail.decode(errors="replace")
    emit("CRABOT_NATIVE_PREREQUISITES_FAILED", {"step": step, "type": type(error).__name__,
         "message": str(error)[:240], "stderr": detail[-1600:],
         "frames": [{"function": frame.name, "line": frame.lineno} for frame in traceback.extract_tb(error.__traceback__)]})
    raise
finally:
    subprocess.run(["/usr/bin/systemctl", "--no-block", "poweroff"], check=False, timeout=10)
'''

def run(*arguments, **options):
    return subprocess.run(arguments, check=True, timeout=30, **options)

def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()

assert os.uname().machine == "x86_64"
stage = Path(tempfile.mkdtemp(prefix="crabot-native-prerequisites-", dir=os.environ["RUNNER_TEMP"]))
os.umask(0o077)
image = stage / "base.qcow2"
subprocess.run(["curl", "--fail", "--location", "--silent", "--show-error", "--retry", "2", "--max-time", "180",
                "--output", str(image), "https://cloud-images.ubuntu.com/minimal/releases/noble/release-20261124/ubuntu-24.04-minimal-cloudimg-amd64.img"],
               check=True, timeout=195)
assert digest(image) == IMAGE_SHA256
machine = stage / "guest.qcow2"
run("qemu-img", "create", "-f", "qcow2", "-F", "qcow2", "-b", str(image), str(machine), "48G", stdout=subprocess.DEVNULL)
variables = stage / "OVMF_VARS_4M.fd"
shutil.copyfile("/usr/share/OVMF/OVMF_VARS_4M.fd", variables)
unit = """[Unit]
Description=Native x64 installation prerequisite witness
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -I -B /usr/local/libexec/crabot-native-prerequisites.py
TimeoutStartSec=390
"""
configuration = {"hostname": "crabot-native-x64-prerequisites", "ssh_pwauth": False,
    "write_files": [
        {"path": "/usr/local/libexec/crabot-native-prerequisites.py", "permissions": "0700", "content": GUEST_SOURCE},
        {"path": "/etc/systemd/system/crabot-native-prerequisites.service", "permissions": "0644", "content": unit}],
    "runcmd": [["/usr/bin/systemctl", "daemon-reload"], ["/usr/bin/systemctl", "start", "crabot-native-prerequisites.service"]]}
user_data = stage / "user-data"
user_data.write_text("#cloud-config\n" + json.dumps(configuration) + "\n")
metadata = stage / "meta-data"
metadata.write_text("instance-id: crabot-native-x64-prerequisites\nlocal-hostname: crabot-native-x64-prerequisites\n")
network = stage / "network-config"
network.write_text(json.dumps({"version": 2, "ethernets": {"test-nic": {"match": {"macaddress": "52:54:00:12:34:56"},
                                                                              "dhcp4": True, "optional": True}}}) + "\n")
seed = stage / "seed.iso"
run("cloud-localds", "--network-config=" + str(network), str(seed), str(user_data), str(metadata))
serial = stage / "guest.log"
started = time.monotonic()
arguments = ["qemu-system-x86_64", "-accel", "kvm", "-cpu", "host", "-machine", "q35", "-smp", "4", "-m", "12288",
    "-display", "none", "-monitor", "none", "-no-reboot", "-serial", "file:" + str(serial),
    "-netdev", "user,id=test-net,ipv6=off", "-device", "virtio-net-pci,netdev=test-net,mac=52:54:00:12:34:56",
    "-drive", "if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.fd",
    "-drive", "if=pflash,format=raw,file=" + str(variables),
    "-drive", "if=virtio,format=qcow2,file=" + str(machine), "-drive", "if=virtio,format=raw,readonly=on,file=" + str(seed)]
try:
    subprocess.run(arguments, check=True, timeout=450, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    log = serial.read_text(errors="replace")
    marker = "CRABOT_NATIVE_PREREQUISITES "
    records = [json.loads(line.split(marker, 1)[1]) for line in log.splitlines()
               if marker in line and line.split(marker, 1)[1].startswith("{")]
    assert len(records) == 1 and ("Power down" in log or "Powering off" in log)
    assert digest(image) == IMAGE_SHA256
    print("CRABOT_NATIVE_X64_PREREQUISITE_RECEIPT " + json.dumps({"acceleration": "kvm", "base_image_sha256": IMAGE_SHA256,
          "guest_vcpus": 4, "guest_memory_mib": 12288, "guest_disk_capacity_gib": 48,
          "guest_shared_directories": 0, "guest_port_forwarding": False, "guest_normal_shutdown": True,
          "observed_boot_prepare_and_poweroff_seconds": round(time.monotonic() - started, 3), "guest": records[0]}, sort_keys=True), flush=True)
except BaseException as error:
    detail = getattr(error, "stderr", None)
    if detail:
        print(detail.decode(errors="replace")[-2000:], flush=True)
    if serial.exists():
        lines = serial.read_text(errors="replace").splitlines()
        print("\n".join(line for line in lines if "CRABOT_NATIVE_PREREQUISITES" in line), flush=True)
        print("\n".join(lines[-64:]), flush=True)
    raise
