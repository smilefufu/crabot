"""Prepared native P09 installation witness; no upload or download of Crabot input.

Run on an approved disposable x64 KVM runner only after package transfer approval.
Argument 1 is the locally assembled, exact P09 archive. The sibling guest witness
must match its pinned digest. This script does not open the x64 business gate.
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import time

ARCHIVE_BYTES = 1789732387
ARCHIVE_SHA256 = "2241466572cfcb545a7a699b8e6d072c8726fbcbeb824fece907cdc5d1748c59"
IMAGE_SHA256 = "d80fe50055e780901549d0dfab203551d79e31cb0fa9ac2b4d45efa1e8a51052"
GUEST_SHA256 = "78d04799b2799f2029c39d1687ae37bed9cc0d3330520ce7d6ad31262801c629"


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def prepare_readonly_carrier(source, target, expected_bytes, expected_sha256):
    """Verify one regular input, then pad its new private copy to a raw disk sector."""
    source_fd = os.open(source, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
    created = False
    try:
        with os.fdopen(source_fd, "rb") as stream:
            original = os.fstat(stream.fileno())
            if not stat.S_ISREG(original.st_mode) or original.st_size != expected_bytes:
                raise ValueError("Archive must be a regular file of the pinned size")
            target_fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC | os.O_NOFOLLOW, 0o600)
            created = True
            whole = hashlib.sha256()
            with os.fdopen(target_fd, "wb") as output:
                remaining = expected_bytes
                while remaining:
                    data = stream.read(min(8 * 1024**2, remaining))
                    if not data:
                        raise ValueError("Archive ended early")
                    whole.update(data)
                    output.write(data)
                    remaining -= len(data)
                current = os.fstat(stream.fileno())
                identity = lambda info: (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
                if stream.read(1) or identity(current) != identity(original):
                    raise ValueError("Archive changed while copying")
                if whole.hexdigest() != expected_sha256:
                    raise ValueError("Archive digest does not match the pinned input")
                padding = (-expected_bytes) % 512
                output.write(bytes(padding))
                output.flush()
                os.fsync(output.fileno())
                os.fchmod(output.fileno(), 0o400)
        return {"archive_bytes": expected_bytes, "archive_sha256": expected_sha256,
                "zero_padding_bytes": padding, "carrier_bytes": expected_bytes + padding,
                "carrier_mode": oct(stat.S_IMODE(target.stat().st_mode))}
    except BaseException:
        if created:
            target.unlink()
        raise


def main():
    assert len(sys.argv) == 2 and os.geteuid() == 0 and os.uname().machine == "x86_64"
    assert stat.S_ISCHR(Path("/dev/kvm").stat().st_mode)
    guest = Path(__file__).with_name("linux-x64-p09-native-install-guest-aligned-20261208.py")
    assert digest(guest) == GUEST_SHA256
    archive = Path(sys.argv[1])
    runner_temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    assert runner_temp.is_dir() and not runner_temp.stat().st_mode & 0o002
    assert shutil.disk_usage(runner_temp).free >= 20 * 1024**3
    os.umask(0o077)
    stage = Path(tempfile.mkdtemp(prefix="crabot-native-p09-install-", dir=runner_temp))
    environment = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C.UTF-8"}

    def run(*arguments, timeout=30, **options):
        return subprocess.run(arguments, check=True, timeout=timeout, env=environment, **options)

    carrier = stage / "p09-readonly.raw"
    carrier_receipt = prepare_readonly_carrier(archive, carrier, ARCHIVE_BYTES, ARCHIVE_SHA256)
    image = stage / "base.qcow2"
    run("curl", "--fail", "--location", "--silent", "--show-error", "--retry", "2", "--max-time", "180",
        "--output", str(image),
        "https://cloud-images.ubuntu.com/minimal/releases/noble/release-20261124/ubuntu-24.04-minimal-cloudimg-amd64.img",
        timeout=195)
    assert digest(image) == IMAGE_SHA256
    machine = stage / "guest.qcow2"
    run("qemu-img", "create", "-f", "qcow2", "-F", "qcow2", "-b", str(image), str(machine), "48G",
        stdout=subprocess.DEVNULL)
    variables = stage / "OVMF_VARS_4M.fd"
    shutil.copyfile("/usr/share/OVMF/OVMF_VARS_4M.fd", variables)
    unit = """[Unit]
Description=Native x64 sealed P09 installation witness
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -I -B /usr/local/libexec/crabot-p09-native-install.py
TimeoutStartSec=1400

[Install]
WantedBy=multi-user.target
"""
    configuration = {"hostname": "crabot-native-p09-install", "ssh_pwauth": False,
        "write_files": [
            {"path": "/usr/local/libexec/crabot-p09-native-install.py", "permissions": "0700", "content": guest.read_text()},
            {"path": "/etc/systemd/system/crabot-p09-native-install.service", "permissions": "0644", "content": unit}],
        "runcmd": [["/usr/bin/systemctl", "daemon-reload"],
                   ["/usr/bin/systemctl", "enable", "--now", "crabot-p09-native-install.service"]]}
    user_data = stage / "user-data"
    user_data.write_text("#cloud-config\n" + json.dumps(configuration) + "\n")
    metadata = stage / "meta-data"
    metadata.write_text("instance-id: crabot-native-p09-install\nlocal-hostname: crabot-native-p09-install\n")
    network = stage / "network-config"
    network.write_text(json.dumps({"version": 2, "ethernets": {"test-nic": {
        "match": {"macaddress": "52:54:00:12:34:56"}, "dhcp4": True, "optional": True}}}) + "\n")
    seed = stage / "seed.iso"
    run("cloud-localds", "--network-config=" + str(network), str(seed), str(user_data), str(metadata))
    serial = stage / "guest.log"
    arguments = ["qemu-system-x86_64", "-accel", "kvm", "-cpu", "host", "-machine", "q35", "-smp", "4", "-m", "12288",
        "-display", "none", "-monitor", "none", "-no-reboot", "-serial", "file:" + str(serial),
        "-netdev", "user,id=test-net,ipv6=off", "-device", "virtio-net-pci,netdev=test-net,mac=52:54:00:12:34:56",
        "-drive", "if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.fd",
        "-drive", "if=pflash,format=raw,file=" + str(variables),
        "-drive", "if=virtio,format=qcow2,file=" + str(machine),
        "-drive", "if=virtio,format=raw,readonly=on,file=" + str(seed),
        "-drive", "if=virtio,format=raw,readonly=on,file=" + str(carrier)]
    started = time.monotonic()
    try:
        run(*arguments, timeout=1500, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        log = serial.read_text(errors="replace")
        marker = "CRABOT_P09_NATIVE_INSTALL "
        records = [json.loads(line.split(marker, 1)[1]) for line in log.splitlines()
                   if marker in line and line.split(marker, 1)[1].startswith("{")]
        assert len(records) == 1 and "CRABOT_P09_NATIVE_INSTALL_FAILED " not in log
        assert "Power down" in log or "Powering off" in log
        assert digest(image) == IMAGE_SHA256
        assert carrier.stat().st_size == carrier_receipt["carrier_bytes"]
        receipt = {"acceleration": "kvm", "base_image_sha256": IMAGE_SHA256, "guest_witness_sha256": GUEST_SHA256,
            "guest_vcpus": 4, "guest_memory_mib": 12288, "guest_disk_capacity_gib": 48,
            "guest_shared_directories": 0, "guest_port_forwarding": False, "guest_github_credentials": False,
            "guest_normal_shutdown": True, "read_only_package_carrier": carrier_receipt,
            "observed_boot_install_and_poweroff_seconds": round(time.monotonic() - started, 3),
            "guest": records[0], "product_business_qualified": False}
        (stage / "result.json").write_text(json.dumps(receipt, indent=2) + "\n")
        print("CRABOT_NATIVE_P09_INSTALL_RECEIPT " + json.dumps(receipt, sort_keys=True), flush=True)
    except BaseException as error:
        detail = getattr(error, "stderr", None)
        if detail:
            print(detail.decode(errors="replace")[-2000:], flush=True)
        if serial.exists():
            lines = serial.read_text(errors="replace").splitlines()
            print("\n".join(line for line in lines if "CRABOT_P09_NATIVE_INSTALL" in line), flush=True)
            print("\n".join(lines[-64:]), flush=True)
        raise


if __name__ == "__main__":
    main()
