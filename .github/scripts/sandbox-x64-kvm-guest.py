"""Qualify native KVM startup and the same disk across two clean guest boots."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

EXPECTED_IMAGE_SHA256 = "d80fe50055e780901549d0dfab203551d79e31cb0fa9ac2b4d45efa1e8a51052"
GUEST_SOURCE = r'''import hashlib
import json
import os
from pathlib import Path
import secrets
import subprocess
import time
import uuid

def emit(label, value):
    with open("/dev/ttyS0", "w") as output:
        output.write(label + " " + json.dumps(value, sort_keys=True) + "\n")
        output.flush()

try:
    assert os.geteuid() == 0 and os.uname().machine == "x86_64"
    assert Path("/proc/1/comm").read_text().strip() == "systemd"
    assert os.cpu_count() == 4
    memory_total = int(next(line.split()[1] for line in Path("/proc/meminfo").read_text().splitlines()
                            if line.startswith("MemTotal:"))) * 1024
    assert memory_total > 10 * 1024**3
    controllers = set(Path("/sys/fs/cgroup/cgroup.controllers").read_text().split())
    assert {"cpu", "memory", "pids"} <= controllers
    assert Path("/sys/module/apparmor/parameters/enabled").read_text().strip() == "Y"
    assert not any(p.exists() for p in (Path("/opt/crabot"), Path("/etc/crabot"), Path("/var/lib/crabot-execution")))
    assert not any((p / "device").exists() for p in Path("/sys/class/net").iterdir())

    probe = """from pathlib import Path
import json
scope = Path('/sys/fs/cgroup') / Path('/proc/self/cgroup').read_text().strip().split('::', 1)[1].lstrip('/')
print(json.dumps({name: (scope / name).read_text().strip() for name in
                  ('memory.max', 'memory.swap.max', 'pids.max', 'cpu.max')}))
"""
    result = subprocess.run([
        "/usr/bin/systemd-run", "--quiet", "--pipe", "--wait", "--collect",
        "--unit=cq-native-cgroup-probe.service", "-p", "MemoryMax=64M", "-p", "MemorySwapMax=0",
        "-p", "TasksMax=16", "-p", "CPUQuota=50%", "/usr/bin/python3", "-I", "-B", "-c", probe,
    ], capture_output=True, text=True, check=True, timeout=15)
    limits = json.loads(result.stdout)
    assert limits["memory.max"] == "67108864" and limits["memory.swap.max"] == "0" and limits["pids.max"] == "16"
    quota, period = map(int, limits["cpu.max"].split())
    assert quota * 2 == period
    probe_group = Path("/sys/fs/cgroup/system.slice/cq-native-cgroup-probe.service")
    for _ in range(20):
        if not probe_group.exists():
            break
        time.sleep(.1)
    assert not probe_group.exists()
    boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
    uuid.UUID(boot)
    directory = Path("/var/lib/crabot-native-qualification")
    directory.mkdir(mode=0o700, exist_ok=True)
    marker = directory / "boot-proof.json"
    previous = json.loads(marker.read_text()) if marker.exists() else None
    if previous:
        assert previous["phase"] == 1 and previous["boot_id"] != boot
        token = previous["marker"]
        phase = 2
    else:
        token = secrets.token_hex(16)
        phase = 1
    current = {"boot_id": boot, "phase": phase, "marker": token}
    with marker.open("w") as stream:
        stream.write(json.dumps(current) + "\n")
        stream.flush()
        os.fsync(stream.fileno())
    marker.chmod(0o600)
    descriptor = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)
    emit("CRABOT_NATIVE_GUEST_BOOT", {
        "phase": phase, "boot_id": boot, "marker_sha256": hashlib.sha256(token.encode()).hexdigest(),
        "architecture": os.uname().machine, "kernel": os.uname().release,
        "memory_total_bytes": memory_total, "logical_cpus": os.cpu_count(),
        "systemd_pid1": True, "apparmor_enabled": True, "cgroup_probe": limits,
        "cgroup_probe_retired": True, "network_interfaces_with_device": 0,
    })
    subprocess.run(["/usr/bin/systemctl", "--no-block", "poweroff"], check=True, timeout=10)
except BaseException as error:
    emit("CRABOT_NATIVE_GUEST_FAILED", {"type": type(error).__name__, "message": str(error)[:200]})
    raise
'''

def run(*arguments, **options):
    return subprocess.run(arguments, check=True, timeout=30, **options)

def digest(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()

assert os.uname().machine == "x86_64"
stage = Path(tempfile.mkdtemp(prefix="crabot-native-kvm-", dir=os.environ["RUNNER_TEMP"]))
os.umask(0o077)
image = stage / "base.qcow2"
url = "https://cloud-images.ubuntu.com/minimal/releases/noble/release-20261124/ubuntu-24.04-minimal-cloudimg-amd64.img"
subprocess.run(["curl", "--fail", "--location", "--silent", "--show-error", "--retry", "2",
                "--max-time", "180", "--output", str(image), url], check=True, timeout=195)
assert digest(image) == EXPECTED_IMAGE_SHA256
machine = stage / "guest.qcow2"
run("qemu-img", "create", "-f", "qcow2", "-F", "qcow2", "-b", str(image), str(machine), "32G",
    stdout=subprocess.DEVNULL)
code = Path("/usr/share/OVMF/OVMF_CODE_4M.fd")
variables = stage / "OVMF_VARS_4M.fd"
assert code.is_file()
shutil.copyfile("/usr/share/OVMF/OVMF_VARS_4M.fd", variables)
unit = """[Unit]
Description=Native x64 qualification boot witness
After=local-fs.target

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -I -B /usr/local/libexec/crabot-native-boot-probe.py
TimeoutStartSec=30

[Install]
WantedBy=multi-user.target
"""
configuration = {
    "hostname": "crabot-native-x64-qualification",
    "ssh_pwauth": False,
    "write_files": [
        {"path": "/usr/local/libexec/crabot-native-boot-probe.py", "permissions": "0700", "content": GUEST_SOURCE},
        {"path": "/etc/systemd/system/crabot-native-boot-probe.service", "permissions": "0644", "content": unit},
    ],
    "runcmd": [
        ["/usr/bin/systemctl", "daemon-reload"],
        ["/usr/bin/systemctl", "enable", "--now", "crabot-native-boot-probe.service"],
    ],
}
user_data = stage / "user-data"
user_data.write_text("#cloud-config\n" + json.dumps(configuration) + "\n")
metadata = stage / "meta-data"
metadata.write_text("instance-id: crabot-native-kvm-preflight\nlocal-hostname: crabot-native-x64-qualification\n")
network = stage / "network-config"
network.write_text("version: 2\nethernets: {}\n")
seed = stage / "seed.iso"
run("cloud-localds", "--network-config=" + str(network), str(seed), str(user_data), str(metadata))
receipts = []
for phase in (1, 2):
    serial = stage / ("boot-" + str(phase) + ".log")
    started = time.monotonic()
    arguments = [
        "qemu-system-x86_64", "-accel", "kvm", "-cpu", "host", "-machine", "q35",
        "-smp", "4", "-m", "12288", "-display", "none", "-monitor", "none", "-no-reboot",
        "-serial", "file:" + str(serial), "-nic", "none",
        "-drive", "if=pflash,format=raw,readonly=on,file=" + str(code),
        "-drive", "if=pflash,format=raw,file=" + str(variables),
        "-drive", "if=virtio,format=qcow2,file=" + str(machine),
        "-drive", "if=virtio,format=raw,readonly=on,file=" + str(seed),
    ]
    try:
        subprocess.run(arguments, check=True, timeout=210, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        log = serial.read_text(errors="replace")
        marker = "CRABOT_NATIVE_GUEST_BOOT "
        received = [json.loads(line.split(marker, 1)[1]) for line in log.splitlines()
                    if marker in line and line.split(marker, 1)[1].startswith("{")]
        assert len(received) == 1 and received[0]["phase"] == phase
        assert "Power down" in log or "Powering off" in log
        record = received[0]
        record["observed_boot_and_poweroff_seconds"] = round(time.monotonic() - started, 3)
        receipts.append(record)
        print("CRABOT_NATIVE_KVM_PHASE " + json.dumps(record, sort_keys=True), flush=True)
    except BaseException as error:
        detail = getattr(error, "stderr", None)
        if detail:
            print(detail.decode(errors="replace")[-2000:], flush=True)
        if serial.exists():
            print("\n".join(serial.read_text(errors="replace").splitlines()[-48:]), flush=True)
        raise
assert receipts[0]["boot_id"] != receipts[1]["boot_id"]
assert receipts[0]["marker_sha256"] == receipts[1]["marker_sha256"]
assert digest(image) == EXPECTED_IMAGE_SHA256
print("CRABOT_NATIVE_KVM_REBOOT " + json.dumps({
    "acceleration": "kvm", "base_image_sha256": EXPECTED_IMAGE_SHA256,
    "guest_vcpus": 4, "guest_memory_mib": 12288, "guest_disk_capacity_gib": 32,
    "guest_shared_directories": 0, "guest_network_devices": 0,
    "same_disk_across_distinct_boots": True, "both_normal_shutdowns": True,
    "actual_cgroup_limits_before_and_after": True, "phases": receipts,
    "product_installed": False,
}, sort_keys=True))
