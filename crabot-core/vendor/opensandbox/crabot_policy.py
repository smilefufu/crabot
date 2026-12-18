"""Root-only resource/request enforcement for the pinned dedicated OpenSandbox.

Crabot owns identity and commitments. This hook neither accepts employee input
nor replaces upstream lifecycle. The factory must run in its private platform
network namespace: a loopback publish alone does not exclude other host UIDs.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import threading
import time

_current = threading.local()
_UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,255}")
_object_capacity_lock = threading.Lock()
_object_capacity_original = None
APPARMOR_PROFILE = "crabot-sandbox-v1"
SECURITY_ASSETS = {
    "seccomp-base.json": "6416b47770785a41ac59073cdc77d9fe98517df2799dc83ef207e622de3053f6",
    "seccomp-work-arm64.json": "5697fef885a4c2b9614722ccf757d67ab9f2be7fd7219e0a0d5e0f01c2913677",
    "seccomp-work-amd64.json": "25177e883cf046a7ed1f46838c9c63c27e69d144b0ecda708a62a35855dae6c1",
    "apparmor.profile": "f845d721ea7bbc439fef868c9a27c918c0f682f5566cb18e4ebc624d015866c2",
}


def _security_asset(name):
    path = Path(__file__).with_name("security") / name
    if path.resolve(strict=True) != path:
        raise RuntimeError("security asset path changed")
    for directory in [path.parent, *path.parent.parents]:
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise RuntimeError("security asset directory is not protected")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022 or info.st_nlink != 1 or info.st_size > 65536:
            raise RuntimeError("security asset is not protected and bounded")
        data = bytearray()
        while len(data) <= 65536:
            part = os.read(fd, min(8192, 65537 - len(data)))
            if not part:
                break
            data.extend(part)
        if len(data) > 65536 or hashlib.sha256(data).hexdigest() != SECURITY_ASSETS[name]:
            raise RuntimeError("security asset digest changed")
        return bytes(data)
    finally:
        os.close(fd)


def _security_policy(role):
    host = os.uname()
    if host.sysname != "Linux" or host.machine not in ("aarch64", "x86_64") or role not in ("work", "auxiliary", "infrastructure"):
        raise RuntimeError("unqualified workload security platform or role")
    _security_asset("apparmor.profile")
    work_profile = "seccomp-work-amd64.json" if host.machine == "x86_64" else "seccomp-work-arm64.json"
    return json.loads(_security_asset(work_profile if role == "work" else "seccomp-base.json"))


def _verify_security(attrs, role, pid):
    expected = _security_policy(role)
    options = (attrs.get("HostConfig") or {}).get("SecurityOpt")
    if not isinstance(options, list) or len(options) != 3 or any(not isinstance(item, str) for item in options) or options.count("no-new-privileges=true") != 1 or options.count("apparmor=" + APPARMOR_PROFILE) != 1:
        raise RuntimeError("fixed workload security options differ")
    seccomp = [item[8:] for item in options if item.startswith("seccomp=")]
    # Canonical JSON also distinguishes booleans from numeric syscall arguments.
    if len(seccomp) != 1 or json.dumps(json.loads(seccomp[0]), sort_keys=True) != json.dumps(expected, sort_keys=True):
        raise RuntimeError("workload seccomp differs from fixed role")
    if pid and attrs.get("AppArmorProfile") != APPARMOR_PROFILE:
        raise RuntimeError("workload AppArmor is not enforced")
    if not pid and attrs.get("AppArmorProfile") != APPARMOR_PROFILE and not (
        attrs.get("AppArmorProfile") == "" and (attrs.get("State") or {}).get("Status") == "created"
    ):
        raise RuntimeError("created workload AppArmor differs")


def _process_group(process):
    paths = [line[3:] for line in (process / "cgroup").read_text().splitlines() if line.startswith("0::")]
    if len(paths) != 1:
        raise RuntimeError("backend process cgroup is not verified")
    return paths[0]


def _process_start_ticks(process):
    fields = (process / "stat").read_text().rpartition(") ")[2].split()
    if (len(fields) <= 19 or fields[0] in ("Z", "X", "x")
            or not re.fullmatch(r"[1-9][0-9]{0,19}", fields[19])):
        raise RuntimeError("backend process identity is not verified")
    return fields[19]


def _verify_running_apparmor(container, process, parent, just_started):
    enforced = APPARMOR_PROFILE + " (enforce)"
    label_file = process / "attr/current"
    if not just_started:
        if label_file.read_text().strip() != enforced:
            raise RuntimeError("workload AppArmor is not enforced")
        return

    original = container.attrs
    container_id = original.get("Id")
    state = original.get("State") or {}
    pid = state.get("Pid")
    if (not isinstance(container_id, str) or not re.fullmatch(r"[a-f0-9]{64}", container_id)
            or container_id != container.id or state.get("Running") is not True
            or any(state.get(key) for key in ("Paused", "Restarting", "Dead"))):
        raise RuntimeError("backend startup container identity is not verified")
    group = parent.rstrip("/") + "/docker-" + container_id + ".scope"
    original_start = _process_start_ticks(process)

    def assert_original_process():
        if _process_group(process) != group or _process_start_ticks(process) != original_start:
            raise RuntimeError("backend process changed during AppArmor verification")

    label = label_file.read_text().strip()
    if label == enforced:
        assert_original_process()
        return
    if label != "unconfined":
        raise RuntimeError("workload AppArmor is not enforced")

    # The bundled runc acknowledges start before execve applies the profile.
    deadline = time.monotonic_ns() + 200_000_000

    def remaining_ns():
        remaining = deadline - time.monotonic_ns()
        if remaining <= 0:
            raise RuntimeError("workload AppArmor is not enforced")
        return remaining

    assert_original_process()
    while label == "unconfined":
        time.sleep(min(10_000_000, remaining_ns()) / 1_000_000_000)
        remaining_ns()
        assert_original_process()
        label = label_file.read_text().strip()

    if label != enforced:
        raise RuntimeError("workload AppArmor is not enforced")
    # Use the installed Docker client's inspect route with a per-request
    # deadline. Changing its shared default would affect sibling creations.
    api = container.client.api
    response = api._get(api._url("/containers/{0}/json", container_id), timeout=remaining_ns() / 1_000_000_000)
    current = api._result(response, True)
    state = current.get("State") or {}
    if (container.id != container_id or state.get("Pid") != pid or state.get("Running") is not True
            or any(state.get(key) for key in ("Paused", "Restarting", "Dead"))
            or any(current.get(key) != original.get(key) for key in ("Id", "HostConfig", "Config", "AppArmorProfile"))):
        raise RuntimeError("backend container changed during AppArmor verification")
    assert_original_process()
    if label_file.read_text().strip() != enforced:
        raise RuntimeError("workload AppArmor is not enforced")
    assert_original_process()
    remaining_ns()


def _private_json(path, maximum=65536):
    path = Path(path)
    if not path.is_absolute() or path.resolve(strict=True) != path:
        raise RuntimeError("backend policy path is not canonical")
    for directory in [path.parent, *path.parent.parents]:
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise RuntimeError("backend policy ancestor is not protected")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077 or info.st_nlink != 1 or info.st_size > maximum:
            raise RuntimeError("backend policy is not a bounded private root record")
        data = bytearray()
        while len(data) <= maximum:
            part = os.read(fd, min(8192, maximum + 1 - len(data)))
            if not part:
                break
            data.extend(part)
        if len(data) > maximum:
            raise RuntimeError("backend policy exceeds byte limit")
        return json.loads(data), hashlib.sha256(data).hexdigest()
    finally:
        os.close(fd)


def _role(value, require_cgroup=True):
    if set(value) != {"parent", "cgroup_path", "memory_bytes", "nano_cpus", "pids"}:
        raise RuntimeError("invalid backend role")
    if not re.fullmatch(r"[A-Za-z0-9_-]+\.slice", value["parent"]):
        raise RuntimeError("backend role parent must be fixed")
    group = Path(value["cgroup_path"])
    if not group.is_absolute() or ".." in group.parts or str(group) == "/":
        raise RuntimeError("invalid backend cgroup path")
    if any(type(value[key]) is not int or not 0 < value[key] <= 9007199254740991 for key in ("memory_bytes", "nano_cpus", "pids")):
        raise RuntimeError("backend role limits must be positive safe integers")
    if require_cgroup and not (Path("/sys/fs/cgroup") / str(group).lstrip("/") / "cgroup.procs").is_file():
        raise RuntimeError("backend role cgroup is not prepared")
    return value


def platform():
    value, _ = _private_json(os.environ["CRABOT_EXECUTION_PLATFORM"])
    if set(value) != {"version", "docker_host", "plans_directory", "infrastructure", "object_capacity_file"} or value["version"] != 1:
        raise RuntimeError("unsupported backend platform policy")
    if value["docker_host"] != os.environ.get("DOCKER_HOST") or not value["docker_host"].startswith("unix://"):
        raise RuntimeError("backend engine socket mismatch")
    directory = Path(value["plans_directory"])
    if not directory.is_absolute() or directory.resolve(strict=True) != directory:
        raise RuntimeError("backend plan directory is not canonical")
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077:
        raise RuntimeError("backend plan directory is not private")
    _role(value["infrastructure"])
    if not isinstance(value["object_capacity_file"], str) or not Path(value["object_capacity_file"]).is_absolute():
        raise RuntimeError("backend object capacity source is not fixed")
    return value


def _object_read(file):
    fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise RuntimeError("object capacity observation is not protected")
        data = bytearray()
        while len(data) <= 8192:
            part = os.read(fd, 8193 - len(data))
            if not part: break
            data.extend(part)
        if len(data) > 8192: raise RuntimeError("object capacity observation exceeds bound")
        return data.decode().strip()
    finally:
        os.close(fd)


def _object_capacity():
    global _object_capacity_original
    source = platform()["object_capacity_file"]
    p, digest = _private_json(source, 8192)
    fields = {"version", "producer", "max_work_slots", "max_control_slots", "max_helpers", "work_max_descendants", "control_max_descendants", "platform", "infrastructure", "helpers"}
    numbers = [p.get(k) for k in ("max_work_slots", "max_control_slots", "max_helpers", "work_max_descendants", "control_max_descendants")]
    if set(p) != fields or p["version"] != 1 or p["producer"] != "opensandbox-1.2.1-crabot-v1" or any(type(v) is not int or v <= 0 for v in numbers):
        raise RuntimeError("unqualified object capacity profile")
    if p["max_work_slots"] > 65536 or p["max_control_slots"] > 99 or p["max_helpers"] > 256 or not 6 <= p["work_max_descendants"] <= 1048576 or p["control_max_descendants"] > 1048576:
        raise RuntimeError("invalid object capacity limits")
    scopes = [(p["platform"], 8 * p["max_work_slots"] + 4 * p["max_control_slots"] + p["max_helpers"] + 5),
              (p["infrastructure"], p["max_work_slots"] + 3), (p["helpers"], p["max_helpers"])]
    paths = []
    for scope, reserve in scopes:
        if set(scope) != {"parent", "cgroup_path", "identity", "max_descendants"} or not re.fullmatch(r"[A-Za-z0-9_-]{1,220}\.slice", scope["parent"]):
            raise RuntimeError("invalid object capacity scope")
        path, identity, maximum = Path(scope["cgroup_path"]), scope["identity"], scope["max_descendants"]
        if not path.is_absolute() or str(path) != os.path.normpath(str(path)) or path.name != scope["parent"] or any(c in str(path) for c in "\0\r\n"):
            raise RuntimeError("invalid object capacity parent")
        if type(maximum) is not int or not reserve <= maximum <= 1048576 or set(identity) != {"boot_id", "cgroup_inode", "invocation_id"} or not _UUID.fullmatch(identity["boot_id"]) or not re.fullmatch(r"[1-9][0-9]*", identity["cgroup_inode"]) or not re.fullmatch(r"[a-f0-9]{32}", identity["invocation_id"]):
            raise RuntimeError("invalid object capacity identity or reserve")
        paths.append(str(path))
    if not all(v.startswith(paths[0] + "/") for v in paths[1:]) or paths[1] == paths[2] or paths[1].startswith(paths[2] + "/") or paths[2].startswith(paths[1] + "/"):
        raise RuntimeError("object capacity roles overlap")
    with _object_capacity_lock:
        if _object_capacity_original not in (None, digest): raise RuntimeError("object capacity source changed")
        _object_capacity_original = digest
    env = {"PATH": "/usr/bin:/bin", "LANG": "C", "SYSTEMD_COLORS": "0", "SYSTEMD_PAGER": "cat"}
    for scope, reserve in scopes:
        names = ["Id", "LoadState", "Transient", "FragmentPath", "ControlGroup", "InvocationID", "Job"]
        result = subprocess.run(["/usr/bin/systemctl", "show", scope["parent"], *["--property=" + n for n in names]],
                                env=env, cwd="/", capture_output=True, timeout=5, check=True)
        if len(result.stdout) > 8192 or len(result.stderr) > 8192: raise RuntimeError("object manager observation exceeds bound")
        rows = [line.split("=", 1) for line in result.stdout.decode().strip().splitlines()]
        facts = dict(rows)
        fragment = facts.get("FragmentPath")
        transient = facts.get("Transient") == "yes" and fragment == "/run/systemd/transient/" + scope["parent"]
        installed = facts.get("Transient") == "no" and fragment == "/etc/systemd/system/" + scope["parent"]
        if len(rows) != len(names) or set(facts) != set(names) or facts.get("Id") != scope["parent"] or facts.get("LoadState") != "loaded" or not (transient or installed) or facts.get("ControlGroup") != scope["cgroup_path"] or facts.get("InvocationID") != scope["identity"]["invocation_id"] or facts.get("Job") != "":
            raise RuntimeError("object capacity manager identity changed")
        file = Path(fragment)
        info = file.lstat()
        if file.resolve(strict=True) != file or not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022 or info.st_nlink != 1 or info.st_size > 16384:
            raise RuntimeError("object manager source is not protected")
        group = Path("/sys/fs/cgroup" + scope["cgroup_path"])
        if group.resolve(strict=True) != group: raise RuntimeError("object capacity parent changed")
        for directory in [group, *group.parents, *file.parents]:
            info = directory.lstat()
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
                raise RuntimeError("object capacity ancestor is not protected")
        if _object_read("/proc/sys/kernel/random/boot_id") != scope["identity"]["boot_id"] or str(group.stat().st_ino) != scope["identity"]["cgroup_inode"] or _object_read(group / "cgroup.max.descendants") != str(scope["max_descendants"]):
            raise RuntimeError("object capacity kernel identity changed")
        rows = [line.split(" ") for line in _object_read(group / "cgroup.stat").splitlines()]
        stats = dict(rows)
        if len(stats) != len(rows) or any(not re.fullmatch(r"0|[1-9][0-9]*", stats.get(k, "")) for k in ("nr_descendants", "nr_dying_descendants")):
            raise RuntimeError("object capacity count unavailable")
        visible, dying = int(stats["nr_descendants"]), int(stats["nr_dying_descendants"])
        if visible > 9007199254740991 or dying > 9007199254740991 or visible + dying + reserve > scope["max_descendants"]:
            raise RuntimeError("object capacity exhausted")
    if _private_json(source, 8192)[1] != digest: raise RuntimeError("object capacity source changed during observation")


def plan(domain_id, *, require_cgroup=True):
    if not isinstance(domain_id, str) or not _UUID.fullmatch(domain_id):
        raise RuntimeError("invalid backend domain reference")
    value, digest = _private_json(Path(platform()["plans_directory"]) / ("domain-" + domain_id + ".json"))
    if set(value) != {"version", "domain_id", "owner", "execution_id", "commitment_id", "request_json", "workload_uid", "workload_gid", "roles"} or value["version"] != 1 or value["domain_id"] != domain_id:
        raise RuntimeError("backend plan identity mismatch")
    if set(value["owner"]) != {"instance_id", "runtime_id"} or any(not isinstance(item, str) or not _ID.fullmatch(item)
       for item in [value["owner"]["instance_id"], value["owner"]["runtime_id"], value["execution_id"], value["commitment_id"]]):
        raise RuntimeError("invalid backend owner identity")
    if set(value["roles"]) != {"work", "auxiliary"}:
        raise RuntimeError("invalid backend role set")
    for role in value["roles"].values():
        _role(role, require_cgroup)
    if type(value["workload_uid"]) is not int or not 0 < value["workload_uid"] <= 0xfffffffe or type(value["workload_gid"]) is not int or not 0 <= value["workload_gid"] <= 0xfffffffe:
        raise RuntimeError("backend workload identity must be unprivileged")
    if not isinstance(value["request_json"], str) or len(value["request_json"].encode()) > 49152:
        raise RuntimeError("invalid backend request bound")
    request = json.loads(value["request_json"])
    if "metadata" in request or not re.fullmatch(r"sha256:[a-f0-9]{64}", (request.get("image") or {}).get("uri", "")):
        raise RuntimeError("backend request must use a pinned image")
    if request.get("snapshotId") or request.get("lifecycle") or request.get("credentialProxy") or request.get("extensions"):
        raise RuntimeError("unsupported backend bootstrap effects")
    if request.get("networkPolicy") is None or (request.get("platform") or {}).get("os") != "linux":
        raise RuntimeError("backend network/platform policy is required")
    return value, digest


def validate_request(request):
    if set(request.metadata or {}) != {"crabot.domain_id"}:
        raise RuntimeError("backend request requires an exact protected plan reference")
    value, digest = plan(request.metadata["crabot.domain_id"])
    expected = type(request).model_validate(json.loads(value["request_json"]))
    actual = request.model_dump(by_alias=True, exclude_none=True)
    actual.pop("metadata", None)
    if expected.model_dump(by_alias=True, exclude_none=True) != actual:
        raise RuntimeError("backend request differs from its protected plan")
    return value, digest


def _creation_peer():
    boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
    fields = Path("/proc/self/stat").read_bytes().rpartition(b") ")[2].split()
    ticks = fields[19].decode("ascii")
    core = os.environ.get("CRABOT_EXECUTION_CORE_ID", "")
    if not _UUID.fullmatch(boot) or not re.fullmatch(r"[a-f0-9]{64}", core) or not re.fullmatch(r"[1-9][0-9]{0,19}", ticks):
        raise RuntimeError("backend creation peer is not verified")
    return {"boot_id": boot, "core_id": core, "server_pid": os.getpid(), "server_start_ticks": ticks}


def _sync_receipt_directory(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _create_receipt_file(path, value):
    data = (json.dumps(value, separators=(",", ":")) + "\n").encode("utf-8")
    if len(data) > 4096:
        raise RuntimeError("backend creation receipt exceeds its bound")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as file:
        file.write(data)
        file.flush()
        os.fsync(file.fileno())


def _creation_phase(directory, identity):
    stage, _ = _private_json(directory / ("creation-" + identity["domain_id"] + ".json"), 4096)
    phase = stage.get("phase")
    if stage != dict(identity, version=2, phase=phase) or phase not in ("dispatching", "retired"):
        raise RuntimeError("backend creation stage is not verified")
    return phase


def accept_create(request):
    value, digest = validate_request(request)
    directory = Path(platform()["plans_directory"])
    identity = {key: value[key] for key in ("domain_id", "owner", "execution_id", "commitment_id")}
    identity.update(plan_sha256=digest, backend=_creation_peer())
    if _creation_phase(directory, identity) != "dispatching":
        raise RuntimeError("backend creation is retired")
    path = directory / ("create-receipt-" + identity["domain_id"] + ".json")
    accepted = dict(identity, version=1, state="accepted", sandbox_id=None, reason_code=None)
    _create_receipt_file(path, accepted)
    _sync_receipt_directory(directory)
    return path, identity, accepted


def require_accepted_create(claim):
    path, identity, accepted = claim
    if _private_json(path, 4096)[0] != accepted:
        raise RuntimeError("backend creation receipt changed")
    if _creation_phase(path.parent, identity) == "retired":
        # A delayed claimant can only have created this file after retirement unlinked the original receipt.
        path.unlink()
        _sync_receipt_directory(path.parent)
        raise RuntimeError("backend creation is retired")


def _publish_create_receipt(claim, state, sandbox_id, reason_code):
    require_accepted_create(claim)
    path, _, accepted = claim
    temporary = path.with_name("." + path.stem + ".tmp")
    _create_receipt_file(temporary, dict(accepted, state=state, sandbox_id=sandbox_id, reason_code=reason_code))
    os.replace(temporary, path)
    _sync_receipt_directory(path.parent)


def reject_create(claim):
    _publish_create_receipt(claim, "rejected_before_effect", None, "preflight_failed")


def created(claim, sandbox_id, response_id):
    if not isinstance(response_id, str) or not _UUID.fullmatch(response_id) or sandbox_id != response_id:
        raise RuntimeError("backend creation returned a different identity")
    _publish_create_receipt(claim, "created", sandbox_id, None)


def create_tracked_container(api, **kwargs):
    _bound()
    attempts = _current.create_attempts
    if not attempts:
        _current.container_api = api
    index = len(attempts)
    attempts.append(None)
    result = api.create_container(**kwargs)
    container_id = result.get("Id") if isinstance(result, dict) else None
    if api is _current.container_api and isinstance(container_id, str) and re.fullmatch(r"[a-f0-9]{64}", container_id):
        attempts[index] = container_id
    return result


def _rollback_observed(claim, sandbox_id, api, missing_object):
    bound = getattr(_current, "value", None)
    attempts = getattr(_current, "create_attempts", ())
    if not bound or not attempts or None in attempts or len(set(attempts)) != len(attempts) or api is not _current.container_api:
        return False
    value, digest, original_sandbox = bound
    if original_sandbox != sandbox_id or value["domain_id"] != claim[1]["domain_id"] or digest != claim[1]["plan_sha256"]:
        return False
    volumes = json.loads(value["request_json"]).get("volumes")
    if not isinstance(volumes, list) or not volumes or any(
        not isinstance(volume, dict) or set(volume) - {"name", "host", "mountPath", "readOnly"}
        or not isinstance(volume.get("host"), dict) or set(volume["host"]) != {"path"}
        or not isinstance(volume["host"]["path"], str) or not volume["host"]["path"].startswith("/")
        for volume in volumes
    ):
        return False
    for container_id in attempts:
        try:
            api.inspect_container(container_id)
        except missing_object:
            continue
        except Exception:
            return False
        return False
    return True


def record_failed_create(claim, sandbox_id, api, missing_object):
    if not isinstance(sandbox_id, str) or not _UUID.fullmatch(sandbox_id):
        return
    try:
        if _rollback_observed(claim, sandbox_id, api, missing_object):
            _publish_create_receipt(claim, "rolled_back", sandbox_id, "backend_create_rolled_back")
        else:
            _publish_create_receipt(claim, "accepted", sandbox_id, "backend_outcome_unknown")
    except Exception:
        # The original accepted record still cannot prove settlement.
        pass


def bind(metadata, sandbox_id):
    if getattr(_current, "value", None) is not None:
        raise RuntimeError("backend creation context already occupied")
    value, digest = plan((metadata or {}).get("crabot.domain_id"))
    _current.value = (value, digest, sandbox_id)
    _current.create_attempts = []
    _current.container_api = None


def clear():
    _current.value = None
    _current.create_attempts = []
    _current.container_api = None


def labels():
    value, digest, _ = _bound()
    return {"crabot.domain_id": value["domain_id"], "crabot.plan_sha256": digest,
            "crabot.instance_id": value["owner"]["instance_id"], "crabot.runtime_id": value["owner"]["runtime_id"],
            "crabot.commitment_id": value["commitment_id"]}


def workload_user():
    value, _, _ = _bound()
    return str(value["workload_uid"]) + ":" + str(value["workload_gid"])


def _bound():
    result = getattr(_current, "value", None)
    if result is None:
        raise RuntimeError("backend creation has no protected plan")
    return result


def host_config(role, original):
    from docker.types import LogConfig
    value = platform()["infrastructure"] if role == "infrastructure" else _bound()[0]["roles"][role]
    result = dict(original)
    if role == "auxiliary":
        data, _, sandbox_id = _bound()
        mounts = [item for item in json.loads(data["request_json"]).get("volumes", []) if item.get("mountPath") == "/opt/opensandbox"]
        if len(mounts) != 1 or set(mounts[0].get("host") or {}) != {"path"} or mounts[0].get("readOnly"):
            raise RuntimeError("backend runtime requires its bounded protected mount")
        original_runtime = f"opensandbox-runtime-{sandbox_id}:/opt/opensandbox:rw"
        binds = list(result.get("binds") or [])
        if binds.count(original_runtime) != 1:
            raise RuntimeError("backend runtime mount anchor mismatch")
        result["binds"] = [mounts[0]["host"]["path"] + ":/opt/opensandbox:rw" if item == original_runtime else item for item in binds]
    if result.get("privileged") or result.get("devices") or result.get("device_requests"):
        raise RuntimeError("backend forbids privileged workloads or devices")
    opts = result.get("security_opt") or []
    if opts not in ([], ["no-new-privileges=true"]):
        raise RuntimeError("backend forbids upstream security policy overrides")
    profile = _security_policy(role)
    _object_capacity()
    if set(result.get("cap_add", [])) - ({"NET_ADMIN"} if role == "auxiliary" else set()):
        raise RuntimeError("backend forbids additional workload capabilities")
    drops = set(result.get("cap_drop", [])) | {"AUDIT_WRITE", "MKNOD", "NET_RAW", "SYS_ADMIN", "SYS_MODULE", "SYS_PTRACE", "SYS_TIME", "SYS_TTY_CONFIG"}
    if role != "auxiliary":
        drops.add("NET_ADMIN")
    opts = ["no-new-privileges=true", "apparmor=" + APPARMOR_PROFILE,
            "seccomp=" + json.dumps(profile, separators=(",", ":"))]
    result.update(cgroup_parent=value["parent"], mem_limit=value["memory_bytes"], memswap_limit=value["memory_bytes"],
                  nano_cpus=value["nano_cpus"], pids_limit=value["pids"], security_opt=opts, cap_drop=sorted(drops),
                  log_config=LogConfig(type="local", config={"max-size": "1m", "max-file": "2"}))
    return result


def verify(container, role, running=False, *, retained=False):
    container.reload()
    state = container.attrs.get("State") or {}
    actual = container.attrs.get("HostConfig") or {}
    if retained:
        restart = actual.get("RestartPolicy") or {}
        if (running or role not in ("work", "auxiliary") or state.get("Running") is not False
                or type(state.get("Pid")) is not int or state["Pid"] != 0
                or state.get("Status") not in ("created", "exited")
                or any(state.get(key) for key in ("Paused", "Restarting", "Dead"))
                or actual.get("Privileged") is not False or restart.get("Name") not in ("", "no")
                or restart.get("MaximumRetryCount") != 0):
            raise RuntimeError("retained backend object changed since boot inventory")
    config = container.attrs.get("Config", {})
    actual_labels = config.get("Labels") or {}
    if role == "infrastructure":
        value = platform()["infrastructure"]
    else:
        data, digest = plan(actual_labels.get("crabot.domain_id"), require_cgroup=not retained)
        expected_labels = {"crabot.plan_sha256": digest, "crabot.instance_id": data["owner"]["instance_id"],
                           "crabot.runtime_id": data["owner"]["runtime_id"], "crabot.commitment_id": data["commitment_id"]}
        if any(actual_labels.get(key) != expected for key, expected in expected_labels.items()):
            raise RuntimeError("backend container does not match its protected owner plan")
        value = data["roles"][role]
        if role == "work" and config.get("User") != str(data["workload_uid"]) + ":" + str(data["workload_gid"]):
            raise RuntimeError("backend workload identity inspection mismatch")
    expected = {"CgroupParent": value["parent"], "Memory": value["memory_bytes"], "MemorySwap": value["memory_bytes"],
                "NanoCpus": value["nano_cpus"], "PidsLimit": value["pids"]}
    if any(actual.get(key) != wanted for key, wanted in expected.items()) or actual.get("Privileged"):
        raise RuntimeError("backend resource inspection mismatch; no migration attempted")
    if set(actual.get("CapAdd") or []) - ({"NET_ADMIN"} if role == "auxiliary" else set()):
        raise RuntimeError("backend capability inspection mismatch")
    if "SYS_ADMIN" not in (actual.get("CapDrop") or []):
        raise RuntimeError("backend capability drop was not retained")
    log_config = actual.get("LogConfig") or {}
    if log_config.get("Type") != "local" or log_config.get("Config") != {"max-size": "1m", "max-file": "2"}:
        raise RuntimeError("backend log limit inspection mismatch")
    pid = state.get("Pid", 0)
    if type(pid) is not int or pid < 0:
        raise RuntimeError("backend container PID is not verified")
    _verify_security(container.attrs, role, pid)
    if running and not pid:
        raise RuntimeError("backend container exited before verification")
    if pid:
        process = Path(f"/proc/{pid}")
        if not _process_group(process).startswith(value["cgroup_path"].rstrip("/") + "/"):
            raise RuntimeError("backend process escaped its protected resource parent")
        _verify_running_apparmor(container, process, value["cgroup_path"], running)
        if role == "work":
            status = dict(line.split(":", 1) for line in (process / "status").read_text().splitlines() if ":" in line)
            if any(int(item) != data["workload_uid"] for item in status.get("Uid", "").split()) or len(status.get("Uid", "").split()) != 4:
                raise RuntimeError("backend workload UID changed")


def _retained_boot_ids():
    file = Path("/run/crabot-execution-domains/boot-inventory.json")
    try:
        record, digest = _private_json(file, 1048576)
    except FileNotFoundError:
        return set()
    journal, _ = _private_json(Path("/var/lib/crabot-execution/boot-recovery.json"), 262144)
    current = journal.get("current") or {}
    binding = record.get("binding") or {}
    peer = _creation_peer()
    steps = {row["step"]: row for row in current.get("steps", [])}
    inventory = steps.get("backend_images") or {}
    ids = record.get("object_ids")
    if (set(record) != {"version", "binding", "operation_id", "object_ids"} or record["version"] != 1
            or type(journal.get("version")) is not int or journal["version"] not in (1, 2) or binding != current.get("binding")
            or binding.get("boot_id") != peer["boot_id"] or binding.get("core_id") != peer["core_id"]
            or not _UUID.fullmatch(record.get("operation_id", "")) or record["operation_id"] != current.get("operation_id")
            or inventory.get("status") != "completed" or inventory.get("facts", {}).get("inventory_record_sha256") != digest
            or (steps.get("server") or {}).get("status") not in ("dispatching", "completed")
            or not isinstance(ids, list) or len(ids) > 12672
            or any(not isinstance(value, str) or not re.fullmatch(r"[a-f0-9]{64}", value) for value in ids)
            or ids != sorted(set(ids)) or len(ids) != inventory["facts"].get("stopped_objects")):
        raise RuntimeError("retained backend boot inventory is not verified")
    return set(ids)


def verify_restore(service):
    platform()
    retained = _retained_boot_ids()
    restoring = []
    for container in service.docker_client.containers.list(all=True, ignore_removed=True):
        metadata = (container.attrs.get("Config") or {}).get("Labels") or {}
        if metadata.get("opensandbox.io/egress-sidecar-for"):
            role = "auxiliary"
        elif metadata.get("opensandbox.io/id"):
            role = "work"
        elif container.name.startswith("sandbox-execd-"):
            role = "infrastructure"
        else:
            raise RuntimeError("dedicated backend contains an unrecognized object")
        keep = container.id in retained
        verify(container, role, retained=keep)
        if not keep:
            restoring.append(container)
    return restoring
