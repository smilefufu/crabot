#!/usr/bin/env python3
"""Apply fixed request/resource hooks to OpenSandbox release-1.2.1.

Root-only plans are produced by Crabot. Upstream keeps its generic lifecycle;
this patch never connects to Docker during installation.
"""
import argparse
import ast
import hashlib
import json
from pathlib import Path


FILES = {
    "container_ops.py": "c0e742e9c27028eeedde648a86d1d237508648374a15772af8ad5c5283ff95f8",
    "networking.py": "27272548256ecebdeec4433be45b2067278c49b77bb83ce27559d1f2d882c672",
    "runtime.py": "c5fbdd541422159254dc4ca30f3911adc81327c211adea53fb5c3e016d7f7064",
    "docker_service.py": "f8bc3b32e634d27c578e2dac737a8068ea139d2ba0ad2b7cd6b4a425a37379ba",
}

POLICY = Path(__file__).with_name('crabot_policy.py').read_text()
SECURITY = {name: (Path(__file__).with_name('security') / name).read_text()
            for name in ('seccomp-base.json', 'seccomp-work-arm64.json', 'seccomp-work-amd64.json', 'apparmor.profile', 'DERIVATION.json', 'LICENSE')}
ADAPTER_SHA256 = hashlib.sha256(Path(__file__).read_bytes() + b'\0' + POLICY.encode()
    + b''.join(b'\0' + name.encode() + b'\0' + SECURITY[name].encode() for name in sorted(SECURITY))).hexdigest()


def replace_once(text, old, new, label):
    if text.count(old) != 1:
        raise ValueError(f"stable patch anchor mismatch: {label}")
    return text.replace(old, new, 1)


def patched_files(source):
    directory = source / "server/opensandbox_server/services/docker"
    result = {}
    for name, expected in FILES.items():
        path = directory / name
        content = path.read_bytes()
        if hashlib.sha256(content).hexdigest() != expected:
            raise ValueError(f"not the pinned stable source: {name}")
        value = content.decode()
        value = replace_once(value, "logger = logging.getLogger(__name__)",
            "from .crabot_policy import host_config as crabot_host_config, verify as crabot_verify, verify_restore as crabot_verify_restore, bind as crabot_bind, clear as crabot_clear, labels as crabot_labels, workload_user as crabot_workload_user\n\nlogger = logging.getLogger(__name__)", name + " import")
        if name in ("container_ops.py", "networking.py"):
            value = replace_once(value, "logger = logging.getLogger(__name__)",
                "from .crabot_policy import create_tracked_container as crabot_create_container\n\nlogger = logging.getLogger(__name__)", name + " create tracking import")
            create_call = "self.docker_client.api.create_container("
            if value.count(create_call) != (1 if name == "container_ops.py" else 2):
                raise ValueError("stable patch anchor mismatch: workload Docker creates")
            separator = " " if name == "container_ops.py" else ""
            value = value.replace(create_call, "crabot_create_container(self.docker_client.api," + separator)
        if name == "container_ops.py":
            value = replace_once(value, '                self.docker_client.images.pull(image_uri, **pull_kwargs)',
                '                raise HTTPException(\n                    status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,\n                    detail={"code": SandboxErrorCodes.IMAGE_PULL_FAILED,\n                            "message": "Required bundled sandbox image is unavailable or incompatible; repair the installed sandbox payload."},\n                )', "offline-only image availability")
            value = replace_once(value, '                if not requested_windows_platform:\n                    container_kwargs["entrypoint"] = [BOOTSTRAP_PATH]',
                '                container_kwargs["user"] = crabot_workload_user()\n                if not requested_windows_platform:\n                    container_kwargs["entrypoint"] = [BOOTSTRAP_PATH]', "workload UID")
            value = replace_once(value, "        host_config = self.docker_client.api.create_host_config(**host_config_kwargs)",
                '        if unconfine_system_paths:\n            raise RuntimeError("Crabot forbids unconfined system paths")\n        labels.update(crabot_labels())\n        host_config_kwargs = crabot_host_config("work", host_config_kwargs)\n        host_config = self.docker_client.api.create_host_config(**host_config_kwargs)', "work create")
            value = replace_once(value, "            container = self.docker_client.containers.get(container_id)",
                '            container = self.docker_client.containers.get(container_id)\n            crabot_verify(container, "work")', "work inspect")
            value = replace_once(value, "                container.start()", '                container.start()\n                crabot_verify(container, "work", running=True)', "work start")
        elif name == "networking.py":
            value = replace_once(value, "        self._ensure_image_available(egress_image, None, sandbox_id)",
                "        sidecar_labels.update(crabot_labels())\n        self._ensure_image_available(egress_image, None, sandbox_id)", "egress owner labels")
            value = replace_once(value, "            return self.docker_client.api.create_host_config(**sidecar_host_config_kwargs)",
                '            sidecar_host_config_kwargs = crabot_host_config("auxiliary", sidecar_host_config_kwargs)\n            return self.docker_client.api.create_host_config(**sidecar_host_config_kwargs)', "egress create including retry")
            value = replace_once(value, "            sidecar_container = self.docker_client.containers.get(sidecar_container_id)",
                '            sidecar_container = self.docker_client.containers.get(sidecar_container_id)\n            crabot_verify(sidecar_container, "auxiliary")', "egress inspect")
            value = replace_once(value, "                sidecar_container.start()", '                sidecar_container.start()\n                crabot_verify(sidecar_container, "auxiliary", running=True)', "egress start")
        elif name == "runtime.py":
            value = replace_once(value, "                    container = self.docker_client.containers.create(**create_kwargs)",
                '                    create_kwargs = crabot_host_config("infrastructure", create_kwargs)\n                    container = self.docker_client.containers.create(**create_kwargs)\n                    crabot_verify(container, "infrastructure")', "cache create")
            value = replace_once(value, "                    container.start()", '                    container.start()\n                    crabot_verify(container, "infrastructure", running=True)', "cache start")
        else:
            value = replace_once(value, "logger = logging.getLogger(__name__)", """from .crabot_policy import (
    accept_create as crabot_accept_create, require_accepted_create as crabot_require_accepted_create,
    reject_create as crabot_reject_create, created as crabot_created,
    record_failed_create as crabot_record_failed_create,
)

logger = logging.getLogger(__name__)""", "creation receipts")
            start = "        request = await resolve_sandbox_image_from_request(request)\n"
            end = "        def _run() -> None:\n"
            before, after = value.split(start, 1)
            preflight, tail = (start + after).split(end, 1)
            preflight = replace_once(preflight, "        ensure_metadata_labels(request.metadata)\n", "", "metadata validation before acceptance")
            value = (before + "        ensure_metadata_labels(request.metadata)\n        claim = crabot_accept_create(request)\n        try:\n"
                     + "".join("    " + line if line.strip() else line for line in preflight.splitlines(keepends=True))
                     + """        except (Exception, asyncio.CancelledError):
            crabot_reject_create(claim)
            raise

        def _notify(result=None, error=None):
            def complete():
                if future.done():
                    return
                if error is None:
                    future.set_result(result)
                else:
                    future.set_exception(error)
            try:
                loop.call_soon_threadsafe(complete)
            except RuntimeError:
                pass

""" + end + tail)
            value = replace_once(value, "            auto_created_volumes: list[str] = []\n",
                "            auto_created_volumes: list[str] = []\n            entered_backend = False\n", "pre-effect boundary")
            value = replace_once(value, "                pvc_inspect_cache, auto_created_volumes = self._validate_volumes(request)",
                "                crabot_require_accepted_create(claim)\n                crabot_bind(request.metadata, sandbox_id)\n                entered_backend = True\n                pvc_inspect_cache, auto_created_volumes = self._validate_volumes(request)", "creation thread plan")
            value = replace_once(value, "                loop.call_soon_threadsafe(future.set_result, result)\n", "", "reply after durable receipt")
            value = replace_once(value, """                try:
                    loop.call_soon_threadsafe(future.set_exception, exc)
                except RuntimeError:
                    pass
""", """                if entered_backend:
                    crabot_record_failed_create(claim, sandbox_id, self.docker_client.api, DockerNotFound)
                _notify(error=exc)
            else:
                try:
                    crabot_created(claim, sandbox_id, result.id)
                except Exception as exc:
                    _notify(error=exc)
                else:
                    _notify(result=result)
            finally:
                crabot_clear()
""", "publish original creation outcome")
            value = replace_once(value, "        self._restore_existing_sandboxes()",
                "        self._restore_existing_sandboxes(crabot_verify_restore(self))", "restore verified live inventory")
            start = value.index("    def _restore_existing_sandboxes(self) -> None:\n")
            end = value.index("        restored = 0\n", start)
            value = replace_once(value, value[start:end],
                "    def _restore_existing_sandboxes(self, containers) -> None:\n"
                '        """Restore the inventory verified by the fixed Crabot policy."""\n\n',
                "restore without rediscovering retained objects")
        ast.parse(value, filename=name)
        result[path] = value
    ast.parse(POLICY)
    result[directory / "crabot_policy.py"] = POLICY
    result.update({directory / "security" / name: content for name, content in SECURITY.items()})
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True, type=Path)
    parser.add_argument("--check", action="store_true", help="validate original source without writing")
    args = parser.parse_args()
    source = args.source.resolve(strict=True)
    marker = source / ".crabot-execution-patch.json"
    if marker.exists():
        recorded = json.loads(marker.read_text())
        helper = "server/opensandbox_server/services/docker/crabot_policy.py"
        expected = {"server/opensandbox_server/services/docker/" + name for name in FILES} | {helper} | {
            "server/opensandbox_server/services/docker/security/" + name for name in SECURITY}
        if set(recorded) != {"version", "adapter_sha256", "files"} or recorded.get("version") != 1 or recorded.get("adapter_sha256") != ADAPTER_SHA256:
            raise SystemExit("existing patch uses a different adapter; start from the pinned source")
        files = recorded["files"]
        if not isinstance(files, dict) or set(files) != expected or files.get(helper) != hashlib.sha256(POLICY.encode()).hexdigest():
            raise SystemExit("existing patch uses a different policy; start from the pinned source")
        for relative, digest in files.items():
            if hashlib.sha256((source / relative).read_bytes()).hexdigest() != digest:
                raise SystemExit("previously patched source changed; refusing to reapply")
        print("Crabot execution resource patch already matches")
        return
    changes = patched_files(source)
    if not args.check:
        for path, content in changes.items():
            path.parent.mkdir(exist_ok=True)
            path.write_text(content)
        marker.write_text(json.dumps({"version": 1, "adapter_sha256": ADAPTER_SHA256,
                                     "files": {str(path.relative_to(source)): hashlib.sha256(content.encode()).hexdigest()
                                               for path, content in changes.items()}}, indent=2) + "\n")
    print(f"Crabot execution resource patch {'checked' if args.check else 'applied'}: {len(changes)} files")


if __name__ == "__main__":
    main()
