"""No Docker, privileged operations, or network. Real OS qualification is separate."""
import copy
import hashlib
import importlib.util
import json
from pathlib import Path
import sys
import stat
import tempfile
import threading
import types
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location("crabot_backend_policy", Path(__file__).with_name("crabot_policy.py"))
policy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(policy)
DOMAINS = ["70000000-0000-4000-8000-000000000001", "70000000-0000-4000-8000-000000000002"]


def role(owner):
    return {"parent": f"crabot-{owner}-work.slice", "cgroup_path": f"/crabot.slice/crabot-{owner}.slice/crabot-{owner}-work.slice",
            "memory_bytes": 1024 ** 3, "nano_cpus": 1500000000, "pids": 128}


def plan(owner, domain):
    request = {"image": {"uri": "sha256:" + "1" * 64}, "entrypoint": ["/bin/sleep", "infinity"],
               "resourceLimits": {"memory": "1Gi", "cpu": "1.5", "disk": "1Gi"},
               "networkPolicy": {"defaultAction": "deny", "egress": []}, "platform": {"os": "linux", "arch": "arm64"},
               "volumes": [{"name": "runtime", "host": {"path": "/root/bounded/" + domain}, "mountPath": "/opt/opensandbox", "readOnly": False}]}
    return {"version": 1, "domain_id": domain, "owner": {"instance_id": owner, "runtime_id": "runtime-" + owner},
            "execution_id": "work-" + owner, "commitment_id": "commit-" + owner, "request_json": json.dumps(request), "workload_uid": 62001 if owner == "a" else 62002, "workload_gid": 62001 if owner == "a" else 62002,
            "roles": {"work": role(owner), "auxiliary": role(owner)}}


class Request:
    def __init__(self, data):
        self.data = copy.deepcopy(data)
        self.metadata = data.get("metadata")

    @classmethod
    def model_validate(cls, data):
        return cls(data)

    def model_dump(self, **_kwargs):
        return copy.deepcopy(self.data)


class MissingDockerObject(Exception):
    pass


class PolicyTests(unittest.TestCase):
    def setUp(self):
        self.plans = {domain: (plan(owner, domain), owner * 64) for owner, domain in zip("ab", DOMAINS)}
        self.platform = {"plans_directory": "/root/plans", "infrastructure": role("infra")}
        mock = patch.object(policy, "platform", return_value=self.platform)
        mock.start(); self.addCleanup(mock.stop)
        def read_policy(file, maximum=65536):
            if str(file).startswith("/root/plans/domain-"):
                return copy.deepcopy(self.plans[str(file).removeprefix("/root/plans/domain-").removesuffix(".json")])
            raise FileNotFoundError(str(file))

        mock = patch.object(policy, "_private_json", side_effect=read_policy)
        mock.start(); self.addCleanup(mock.stop)
        mock = patch.object(Path, "is_file", return_value=True)
        mock.start(); self.addCleanup(mock.stop)
        mock = patch.object(policy, "_security_asset", side_effect=lambda name: (Path(__file__).with_name("security") / name).read_bytes())
        mock.start(); self.addCleanup(mock.stop)
        mock = patch.object(policy.os, "uname", return_value=types.SimpleNamespace(sysname="Linux", machine="aarch64"))
        mock.start(); self.addCleanup(mock.stop)
        mock = patch.object(policy, "_object_capacity", return_value=None)
        mock.start(); self.addCleanup(mock.stop)
        docker_types = types.ModuleType("docker.types")
        docker_types.LogConfig = lambda **kwargs: kwargs
        mock = patch.dict(sys.modules, {"docker": types.ModuleType("docker"), "docker.types": docker_types})
        mock.start(); self.addCleanup(mock.stop)
        self.addCleanup(policy.clear)

    def test_failed_create_confirms_both_acknowledged_ids_are_gone(self):
        sandbox = DOMAINS[1]
        claim = (None, {"domain_id": DOMAINS[0], "plan_sha256": "a" * 64}, None)
        policy.bind({"crabot.domain_id": DOMAINS[0]}, sandbox)
        api = Mock()
        api.create_container.side_effect = [{"Id": "e" * 64}, {"Id": "f" * 64}]
        api.inspect_container.side_effect = MissingDockerObject()
        policy.create_tracked_container(api, name="fixture-egress")
        policy.create_tracked_container(api, name="fixture-work")
        with patch.object(policy, "_publish_create_receipt") as publish:
            policy.record_failed_create(claim, sandbox, api, MissingDockerObject)
        publish.assert_called_once_with(claim, "rolled_back", sandbox, "backend_create_rolled_back")
        self.assertEqual([call.args[0] for call in api.inspect_container.call_args_list], ["e" * 64, "f" * 64])

    def test_ambiguous_creation_or_inspection_keeps_the_original_charge(self):
        for scenario in ("lost-create", "no-acknowledgment", "still-present", "inspect-timeout", "other-volume"):
            with self.subTest(scenario=scenario):
                original = copy.deepcopy(self.plans[DOMAINS[0]][0])
                claim = (None, {"domain_id": DOMAINS[0], "plan_sha256": "a" * 64}, None)
                if scenario == "other-volume":
                    request = json.loads(self.plans[DOMAINS[0]][0]["request_json"])
                    request["volumes"].append({"name": "other", "pvc": {"claimName": "fixture-volume"}})
                    self.plans[DOMAINS[0]][0]["request_json"] = json.dumps(request)
                api = Mock()
                api.create_container.return_value = {"Id": "e" * 64}
                policy.bind({"crabot.domain_id": DOMAINS[0]}, DOMAINS[1])
                try:
                    if scenario == "lost-create":
                        api.create_container.side_effect = TimeoutError("create result lost")
                        with self.assertRaises(TimeoutError):
                            policy.create_tracked_container(api)
                    elif scenario != "no-acknowledgment":
                        policy.create_tracked_container(api)
                    if scenario == "inspect-timeout":
                        api.inspect_container.side_effect = TimeoutError("inspection lost")
                    elif scenario != "still-present":
                        api.inspect_container.side_effect = MissingDockerObject()
                    with patch.object(policy, "_publish_create_receipt") as publish:
                        policy.record_failed_create(claim, DOMAINS[1], api, MissingDockerObject)
                    publish.assert_called_once_with(claim, "accepted", DOMAINS[1], "backend_outcome_unknown")
                finally:
                    policy.clear()
                    self.plans[DOMAINS[0]] = (original, "a" * 64)

    def container(self, owner, domain):
        labels = {"crabot.domain_id": domain, "crabot.plan_sha256": owner * 64, "crabot.instance_id": owner,
                  "crabot.runtime_id": "runtime-" + owner, "crabot.commitment_id": "commit-" + owner, "opensandbox.io/id": domain}
        limits = role(owner)
        host = {"CgroupParent": limits["parent"], "Memory": limits["memory_bytes"], "MemorySwap": limits["memory_bytes"],
                "NanoCpus": limits["nano_cpus"], "PidsLimit": limits["pids"], "SecurityOpt": ["no-new-privileges=true", "apparmor=" + policy.APPARMOR_PROFILE,
                "seccomp=" + json.dumps(policy._security_policy("work"))],
                "CapDrop": ["SYS_ADMIN"], "LogConfig": {"Type": "local", "Config": {"max-size": "1m", "max-file": "2"}}}
        return types.SimpleNamespace(id=owner * 64, reload=lambda: None, name="sandbox-" + domain,
                                     attrs={"Config": {"Labels": labels, "User": "62001:62001" if owner == "a" else "62002:62002"}, "HostConfig": host, "State": {"Pid": 0, "Status": "created"}, "AppArmorProfile": ""})

    def test_one_server_keeps_parallel_thread_plans_separate(self):
        barrier = threading.Barrier(2)
        result, failures = {}, []
        def run(owner, domain):
            try:
                policy.bind({"crabot.domain_id": domain}, "sandbox-" + owner)
                barrier.wait(timeout=2)
                result[owner] = (policy.host_config("work", {"mem_limit": 1}), policy.labels())
            except BaseException as error:
                failures.append(type(error).__name__)
            finally:
                policy.clear()
        threads = [threading.Thread(target=run, args=(owner, domain)) for owner, domain in zip("ab", DOMAINS)]
        for thread in threads: thread.start()
        for thread in threads: thread.join(3)
        self.assertEqual(failures, [])
        for owner, domain in zip("ab", DOMAINS):
            self.assertEqual(result[owner][0]["cgroup_parent"], role(owner)["parent"])
            self.assertEqual(result[owner][1]["crabot.domain_id"], domain)
            self.assertEqual(result[owner][0]["mem_limit"], 1024 ** 3)
        with self.assertRaisesRegex(RuntimeError, "no protected plan"): policy.host_config("work", {})

    def test_request_must_match_root_plan_and_cannot_add_owner_or_bootstrap_arguments(self):
        data = json.loads(self.plans[DOMAINS[0]][0]["request_json"])
        data["metadata"] = {"crabot.domain_id": DOMAINS[0]}
        policy.validate_request(Request(data))
        for changed in [{**data, "entrypoint": ["sudo"]}, {**data, "volumes": [{"host": {"path": "/"}}]},
                        {**data, "metadata": {"crabot.domain_id": DOMAINS[0], "owner": "b"}}]:
            with self.subTest(changed=changed), self.assertRaises(RuntimeError): policy.validate_request(Request(changed))

    def test_plan_paths_identities_and_role_limits_are_not_selected_by_raw_metadata(self):
        for domain in ["../../etc/passwd", "", None]:
            with self.assertRaises(RuntimeError): policy.plan(domain)
        for mutate in [lambda p: p.update(domain_id=DOMAINS[1]), lambda p: p["roles"]["work"].update(memory_bytes=True),
                       lambda p: p["roles"]["work"].update(cgroup_path="/../host"), lambda p: p["owner"].update(instance_id="bad\nowner"),
                       lambda p: p.update(workload_uid=0)]:
            original = copy.deepcopy(self.plans[DOMAINS[0]])
            mutate(self.plans[DOMAINS[0]][0])
            with self.assertRaises(RuntimeError): policy.plan(DOMAINS[0])
            self.plans[DOMAINS[0]] = original

    def test_privileges_cannot_be_relaxed_by_upstream_host_kwargs(self):
        policy.bind({"crabot.domain_id": DOMAINS[0]}, "sandbox-a")
        for kwargs in [{"privileged": True}, {"devices": ["/dev/kvm"]}, {"cap_add": ["SYS_ADMIN"]}, {"security_opt": ["seccomp=unconfined"]}]:
            with self.assertRaises(RuntimeError): policy.host_config("work", kwargs)
        auxiliary = policy.host_config("auxiliary", {"cap_add": ["NET_ADMIN"], "binds": ["opensandbox-runtime-sandbox-a:/opt/opensandbox:rw"]})
        self.assertNotIn("NET_ADMIN", auxiliary["cap_drop"])
        self.assertEqual(auxiliary["binds"], ["/root/bounded/" + DOMAINS[0] + ":/opt/opensandbox:rw"])
        with self.assertRaisesRegex(RuntimeError, "anchor mismatch"): policy.host_config("auxiliary", {"binds": ["other:/opt/opensandbox:rw"]})
        self.assertIn("NET_ADMIN", policy.host_config("work", {})["cap_drop"])

    def test_upstream_cannot_supply_or_duplicate_a_fixed_security_policy(self):
        policy.bind({"crabot.domain_id": DOMAINS[0]}, "sandbox-a")
        for options in [["seccomp={}"], ["apparmor=docker-default"], ["label=disable"],
                        ["no-new-privileges=false"], ["no-new-privileges=true"] * 2]:
            with self.subTest(options=options), self.assertRaises(RuntimeError):
                policy.host_config("work", {"security_opt": options})

    def test_all_three_roles_apply_the_exact_fixed_profile_without_extra_browser_rights_for_helpers(self):
        policy.bind({"crabot.domain_id": DOMAINS[0]}, "sandbox-a")
        original = {"security_opt": ["no-new-privileges=true"]}
        work = policy.host_config("work", original)
        for role in ("work", "auxiliary", "infrastructure"):
            kwargs = {"binds": ["opensandbox-runtime-sandbox-a:/opt/opensandbox:rw"]} if role == "auxiliary" else original
            actual = policy.host_config(role, kwargs)
            self.assertEqual(actual["security_opt"][:2], ["no-new-privileges=true", "apparmor=" + policy.APPARMOR_PROFILE])
            self.assertEqual(json.loads(actual["security_opt"][2][8:]), policy._security_policy(role))
            self.assertEqual(len(json.loads(actual["security_opt"][2][8:])["syscalls"]), 66 if role == "work" else 60)
        self.assertEqual(original, {"security_opt": ["no-new-privileges=true"]})
        self.assertEqual(len(work["security_opt"]), 3)

    def test_readback_rejects_wrong_role_duplicate_policy_and_wrong_runtime_enforcement(self):
        for kind in ("role", "duplicate", "unknown", "numeric_boolean", "label", "complain"):
            with self.subTest(kind=kind):
                c = self.container("a", DOMAINS[0]); options = c.attrs["HostConfig"]["SecurityOpt"]
                if kind == "role": options[2] = "seccomp=" + json.dumps(policy._security_policy("auxiliary"))
                if kind == "duplicate": options.append(options[1])
                if kind == "unknown": options[1] = "label=disable"
                if kind == "numeric_boolean":
                    profile = policy._security_policy("work"); profile["defaultErrnoRet"] = True
                    options[2] = "seccomp=" + json.dumps(profile)
                if kind in ("label", "complain"):
                    c.attrs["State"]["Pid"] = 123
                    c.attrs["AppArmorProfile"] = "docker-default" if kind == "label" else policy.APPARMOR_PROFILE
                with patch.object(Path, "read_text", return_value=policy.APPARMOR_PROFILE + " (complain)"), self.assertRaises(RuntimeError):
                    policy.verify(c, "work")

    def test_unknown_arch_and_missing_asset_are_not_silently_replaced(self):
        policy.bind({"crabot.domain_id": DOMAINS[0]}, "sandbox-a")
        with patch.object(policy.os, "uname", return_value=types.SimpleNamespace(sysname="Linux", machine="riscv64")), self.assertRaises(RuntimeError):
            policy.host_config("work", {})
        with patch.object(policy, "_security_asset", side_effect=FileNotFoundError), self.assertRaises(FileNotFoundError):
            policy.host_config("work", {})

    def test_restore_checks_each_own_plan_and_rejects_relabelled_foreign_resources(self):
        containers = [self.container(owner, domain) for owner, domain in zip("ab", DOMAINS)]
        service = types.SimpleNamespace(docker_client=types.SimpleNamespace(containers=types.SimpleNamespace(list=lambda **kwargs: containers)))
        policy.verify_restore(service)
        containers[1].attrs["HostConfig"]["CgroupParent"] = role("a")["parent"]
        with self.assertRaisesRegex(RuntimeError, "no migration"): policy.verify_restore(service)

    def test_restore_rejects_unrecognized_objects_and_changed_plan_digest(self):
        container = self.container("a", DOMAINS[0])
        container.attrs["Config"]["Labels"]["crabot.plan_sha256"] = "changed"
        with self.assertRaisesRegex(RuntimeError, "protected owner"): policy.verify(container, "work")
        container.attrs["Config"]["Labels"] = {}
        service = types.SimpleNamespace(docker_client=types.SimpleNamespace(containers=types.SimpleNamespace(list=lambda **kwargs: [container])))
        with self.assertRaisesRegex(RuntimeError, "unrecognized"): policy.verify_restore(service)

    def test_retained_auxiliary_is_statically_verified_and_excluded_from_native_restore(self):
        aux = self.container("a", DOMAINS[0])
        aux.attrs["Config"]["Labels"].pop("opensandbox.io/id")
        aux.attrs["Config"]["Labels"]["opensandbox.io/egress-sidecar-for"] = DOMAINS[0]
        aux.attrs["HostConfig"].update(Privileged=False, RestartPolicy={"Name":"no","MaximumRetryCount":0})
        aux.attrs["HostConfig"]["SecurityOpt"][2] = "seccomp=" + json.dumps(policy._security_policy("auxiliary"))
        aux.attrs["State"] = {"Pid":0,"Status":"exited","Running":False,"Paused":False,"Restarting":False,"Dead":False}
        aux.attrs["AppArmorProfile"] = policy.APPARMOR_PROFILE
        service = types.SimpleNamespace(docker_client=types.SimpleNamespace(containers=types.SimpleNamespace(list=lambda **kwargs: [aux])))
        with patch.object(policy, "_retained_boot_ids", return_value={aux.id}), patch.object(Path, "is_file", return_value=False):
            self.assertEqual(policy.verify_restore(service), [])
            aux.attrs["State"]["Pid"] = 10
            with self.assertRaises(RuntimeError):
                policy.verify_restore(service)
            aux.attrs["State"]["Pid"] = 0
            aux.attrs["HostConfig"]["RestartPolicy"]["Name"] = "always"
            with self.assertRaises(RuntimeError):
                policy.verify_restore(service)
        aux.attrs["HostConfig"]["RestartPolicy"]["Name"] = "no"
        with patch.object(Path, "is_file", return_value=False), self.assertRaisesRegex(RuntimeError, "cgroup is not prepared"):
            policy.verify_restore(service)

    def test_retained_inventory_requires_the_current_boot_record_and_completed_inventory(self):
        identity = {"boot_id": DOMAINS[0], "core_id": "a" * 64, "profile_sha256": "b" * 64}
        record = {"version": 1, "binding": identity, "operation_id": DOMAINS[1], "object_ids": ["a" * 64]}
        digest = "c" * 64
        current = {"binding": identity, "operation_id": DOMAINS[1], "steps": [
            {"step":"backend_images","status":"completed","facts":{"stopped_objects":1,"inventory_record_sha256":digest}},
            {"step":"server","status":"dispatching"},
        ]}

        def mock_read(file, maximum):
            if str(file).endswith("/boot-inventory.json"):
                return copy.deepcopy(record), digest
            return {"version":1, "current":copy.deepcopy(current)}, "f" * 64

        with patch.object(policy, "_private_json", side_effect=mock_read), patch.object(policy, "_creation_peer", return_value=identity):
            self.assertEqual(policy._retained_boot_ids(), {"a" * 64})
            current["steps"][0]["facts"]["inventory_record_sha256"] = "d" * 64
            with self.assertRaises(RuntimeError):
                policy._retained_boot_ids()

    def interrupted_inventory(self, interrupted_step="uplink", server_phase="dispatching"):
        steps = ["runtime_directories", "host_network", "platform_parent", "infrastructure_parent", "helpers_parent",
                 "object_capacity", "security_policy", "anchor", "engine", "backend_images", "uplink", "server", "instances"]
        identity = {"boot_id": DOMAINS[0], "core_id": "a" * 64, "profile_sha256": "b" * 64}
        binding = lambda number: {**identity, "boot_id": f"80000000-0000-4000-8000-{number:012d}"}
        previous = {"operation_id": "90000000-0000-4000-8000-000000000001", "binding": binding(1),
                    "source_boot_id": binding(0)["boot_id"], "phase": "prepared",
                    "steps": [{"step": step, "status": "completed", "facts": {"observed": True}} for step in steps]}
        interrupted = {"operation_id": "90000000-0000-4000-8000-000000000002", "binding": binding(2),
                       "source_boot_id": binding(1)["boot_id"], "phase": "recovering",
                       "steps": [{"step": step, "status": "completed", "facts": {"observed": True}}
                                 for step in steps[:steps.index(interrupted_step)]] + [{"step": interrupted_step, "status": "dispatching"}]}
        interrupted["steps"][9]["facts"]["stopped_objects"] = 0
        digest = "c" * 64
        current = {"operation_id": DOMAINS[1], "binding": identity, "source_boot_id": binding(1)["boot_id"], "phase": "recovering",
                   "steps": [{"step": step, "status": "completed", "facts": {"observed": True}} for step in steps[:11]]
                            + [{"step": "server", "status": server_phase}]}
        current["steps"][9]["facts"].update(stopped_objects=0, inventory_record_sha256=digest)
        if server_phase == "completed": current["steps"][-1]["facts"] = {"observed": True}
        journal = {"version": 2, "initial_install_sha256": "d" * 64, "previous": previous, "interrupted": interrupted, "current": current}
        inventory = {"version": 1, "binding": identity, "operation_id": DOMAINS[1], "object_ids": []}
        def read(file, maximum):
            return (copy.deepcopy(inventory), digest) if str(file).endswith("/boot-inventory.json") else (copy.deepcopy(journal), "f" * 64)
        return identity, journal, inventory, read

    def test_v2_interrupted_recovery_reads_current_verified_inventory_without_restoring_old_work(self):
        for interrupted in ("uplink", "server"):
            for server_phase in ("dispatching", "completed"):
                with self.subTest(interrupted=interrupted, server_phase=server_phase):
                    identity, _, _, read = self.interrupted_inventory(interrupted, server_phase)
                    containers = types.SimpleNamespace(list=Mock(return_value=[]))
                    service = types.SimpleNamespace(docker_client=types.SimpleNamespace(containers=containers))
                    with patch.object(policy, "_private_json", side_effect=read), patch.object(policy, "_creation_peer", return_value=identity):
                        self.assertEqual(policy.verify_restore(service), [])
                    containers.list.assert_called_once_with(all=True, ignore_removed=True)

    def test_v2_current_inventory_still_rejects_changed_binding_receipt_and_unsupported_versions(self):
        for issue in ("hash", "boot", "core", "operation", "count", "server", "unknown_version", "text_version", "boolean_version"):
            with self.subTest(issue=issue):
                identity, journal, inventory, read = self.interrupted_inventory()
                current = journal["current"]
                if issue == "hash": current["steps"][9]["facts"]["inventory_record_sha256"] = "e" * 64
                if issue == "boot": current["binding"]["boot_id"] = "80000000-0000-4000-8000-000000000003"
                if issue == "core": current["binding"]["core_id"] = "0" * 64
                if issue == "operation": inventory["operation_id"] = DOMAINS[0]
                if issue == "count": current["steps"][9]["facts"]["stopped_objects"] = 1
                if issue == "server": current["steps"][-1]["status"] = "pending"
                if issue == "unknown_version": journal["version"] = 3
                if issue == "text_version": journal["version"] = "2"
                if issue == "boolean_version": journal["version"] = True
                peer = {**identity}
                if issue == "boot": peer["boot_id"] = DOMAINS[0]
                if issue == "core": peer["core_id"] = "a" * 64
                with patch.object(policy, "_private_json", side_effect=read), patch.object(policy, "_creation_peer", return_value=peer):
                    with self.assertRaises(RuntimeError): policy._retained_boot_ids()

    def test_security_log_and_actual_cgroup_readback_are_required(self):
        for change in [{"SecurityOpt": []}, {"CapAdd": ["SYS_ADMIN"]}, {"CapDrop": []}, {"LogConfig": {"Type": "json-file"}}]:
            container = self.container("a", DOMAINS[0]); container.attrs["HostConfig"].update(change)
            with self.assertRaises(RuntimeError): policy.verify(container, "work")
        container = self.container("a", DOMAINS[0]); container.attrs["State"]["Pid"] = 123
        container.attrs["AppArmorProfile"] = policy.APPARMOR_PROFILE
        def read(file):
            if file.name == "status": return "Uid:\t62001\t62001\t62001\t62001\n"
            if file.name == "current": return policy.APPARMOR_PROFILE + " (enforce)"
            return "0::/foreign.slice/docker-x.scope\n"
        with patch.object(Path, "read_text", autospec=True, side_effect=read):
            with self.assertRaisesRegex(RuntimeError, "escaped"): policy.verify(container, "work", running=True)

    def started_container(self, role_name):
        container = self.container("a", DOMAINS[0])
        limits = self.platform["infrastructure"] if role_name == "infrastructure" else role("a")
        container.attrs.update(Id=container.id, AppArmorProfile=policy.APPARMOR_PROFILE,
                               State={"Pid": 123, "Status": "running", "Running": True})
        container.attrs["HostConfig"]["CgroupParent"] = limits["parent"]
        container.attrs["HostConfig"]["SecurityOpt"][2] = "seccomp=" + json.dumps(policy._security_policy(role_name))
        container.reload = Mock()
        api = Mock()
        api._url.return_value = "fixture-engine-inspect"
        api._result.return_value = copy.deepcopy(container.attrs)
        container.client = types.SimpleNamespace(api=api)
        return container, limits["cgroup_path"] + "/docker-" + container.id + ".scope"

    def kernel_readback(self, group, *, enforcement_ms=20, change=None):
        elapsed = 0

        def advance(seconds):
            nonlocal elapsed
            elapsed += round(seconds * 1_000_000_000)

        clock = types.SimpleNamespace(monotonic_ns=lambda: elapsed, sleep=Mock(side_effect=advance))

        def read(file):
            self.assertIn(file.name, ("stat", "cgroup", "current", "status"))
            if file.name == "stat":
                start = "22" if change == "birth" and elapsed else "21"
                return "123 (runc (init)) " + " ".join(["S", *["0"] * 18, start])
            if file.name == "cgroup":
                return "0::" + (group + "-other" if change == "group" and elapsed else group) + "\n"
            if file.name == "status":
                return "Uid:\t62001\t62001\t62001\t62001\n"
            if change == "read" and elapsed:
                raise PermissionError("fixture cannot read the label")
            if change == "complain":
                return policy.APPARMOR_PROFILE + " (complain)"
            if enforcement_ms is not None and elapsed >= enforcement_ms * 1_000_000:
                return policy.APPARMOR_PROFILE + " (enforce)"
            return "unconfined\n"

        return clock, read

    def test_just_started_roles_wait_for_same_process_to_enter_enforce_before_returning(self):
        for role_name in ("work", "auxiliary", "infrastructure"):
            with self.subTest(role=role_name):
                container, group = self.started_container(role_name)
                clock, read = self.kernel_readback(group)
                with patch.object(policy, "time", clock, create=True), patch.object(Path, "read_text", autospec=True, side_effect=read):
                    policy.verify(container, role_name, running=True)
                self.assertEqual(clock.monotonic_ns(), 20_000_000)
                self.assertEqual(clock.sleep.call_count, 2)
                container.reload.assert_called_once()
                api = container.client.api
                api._url.assert_called_once_with("/containers/{0}/json", container.id)
                api._get.assert_called_once_with("fixture-engine-inspect", timeout=.18)

    def test_already_enforced_is_immediate_and_restore_cannot_wait(self):
        container, group = self.started_container("work")
        clock, read = self.kernel_readback(group, enforcement_ms=0)
        with patch.object(policy, "time", clock, create=True), patch.object(Path, "read_text", autospec=True, side_effect=read):
            policy.verify(container, "work", running=True)
        clock.sleep.assert_not_called()
        container.reload.assert_called_once()
        container.client.api._get.assert_not_called()

        clock, read = self.kernel_readback(group)
        with patch.object(policy, "time", clock, create=True), patch.object(Path, "read_text", autospec=True, side_effect=read):
            with self.assertRaisesRegex(RuntimeError, "AppArmor"):
                policy.verify(container, "work")
        clock.sleep.assert_not_called()

    def test_immediate_enforce_still_requires_the_original_container_process(self):
        for change in ("other_scope", "process_replaced"):
            with self.subTest(change=change):
                container, group = self.started_container("work")
                if change == "other_scope":
                    group += "-other"
                clock, read = self.kernel_readback(group, enforcement_ms=0)
                label_read = False

                def during_label_readback(file):
                    nonlocal label_read
                    if file.name == "current":
                        label_read = True
                    value = read(file)
                    if file.name == "stat" and label_read and change == "process_replaced":
                        return value.removesuffix("21") + "22"
                    return value

                with patch.object(policy, "time", clock), patch.object(Path, "read_text", autospec=True, side_effect=during_label_readback):
                    with self.assertRaisesRegex(RuntimeError, "process changed"):
                        policy.verify(container, "work", running=True)
                clock.sleep.assert_not_called()

    def test_unconfined_has_a_hard_deadline_and_cannot_be_accepted_at_expiry(self):
        for transition in (None, 200):
            with self.subTest(transition=transition):
                container, group = self.started_container("work")
                clock, read = self.kernel_readback(group, enforcement_ms=transition)
                with patch.object(policy, "time", clock, create=True), patch.object(Path, "read_text", autospec=True, side_effect=read):
                    with self.assertRaisesRegex(RuntimeError, "AppArmor"):
                        policy.verify(container, "work", running=True)
                self.assertEqual(clock.monotonic_ns(), 200_000_000)
                self.assertEqual(clock.sleep.call_count, 20)
                container.reload.assert_called_once()
                container.client.api._get.assert_not_called()

    def test_bootstrap_readback_rejects_identity_changes_and_untrusted_labels(self):
        for case in ("birth", "group", "read", "complain", "engine_profile", "other_leaf", "returned_id", "returned_pid",
                     "returned_options", "late_engine"):
            with self.subTest(case=case):
                container, group = self.started_container("work")
                if case == "engine_profile":
                    container.attrs["AppArmorProfile"] = "docker-default"
                if case == "other_leaf":
                    group += "-other"
                api = container.client.api
                readback = api._result.return_value
                if case == "returned_id":
                    readback["Id"] = "b" * 64
                if case == "returned_pid":
                    readback["State"]["Pid"] += 1
                if case == "returned_options":
                    readback["HostConfig"]["SecurityOpt"] = []
                clock, read = self.kernel_readback(group, change=case)
                if case == "late_engine":
                    api._get.side_effect = lambda *_a, **_kw: clock.sleep(.18)
                with patch.object(policy, "time", clock, create=True), patch.object(Path, "read_text", autospec=True, side_effect=read):
                    with self.assertRaises((OSError, RuntimeError)):
                        policy.verify(container, "work", running=True)
                if case in ("complain", "engine_profile", "other_leaf"):
                    clock.sleep.assert_not_called()
                elif case == "late_engine":
                    self.assertEqual(clock.monotonic_ns(), 200_000_000)
                else:
                    self.assertGreater(clock.monotonic_ns(), 0)
                    self.assertLess(clock.monotonic_ns(), 200_000_000)


class SecurityAssetTests(unittest.TestCase):
    def test_fixed_assets_preserve_every_base_rule_and_only_append_the_documented_six(self):
        directory = Path(__file__).with_name("security")
        base = json.loads((directory / "seccomp-base.json").read_text())
        work = json.loads((directory / "seccomp-work-arm64.json").read_text())
        derivation = json.loads((directory / "DERIVATION.json").read_text())
        self.assertEqual(len(base["syscalls"]), 60)
        self.assertEqual(len(derivation["additional_rules"]), 6)
        self.assertEqual({**base, "syscalls": base["syscalls"] + derivation["additional_rules"]}, work)
        self.assertIn("Modified by Crabot", work["syscalls"][-6]["comment"])
        amd64_bytes = (directory / "seccomp-work-amd64.json").read_bytes()
        amd64_rules = copy.deepcopy(derivation["additional_rules"])
        for rule in amd64_rules:
            rule["includes"] = {"arches": ["amd64"]}
            if "comment" in rule:
                rule["comment"] = rule["comment"].replace("ARM64", "AMD64")
        self.assertEqual({**base, "syscalls": base["syscalls"] + amd64_rules}, json.loads(amd64_bytes))
        self.assertEqual(hashlib.sha256(amd64_bytes).hexdigest(), derivation["amd64_work"]["work_sha256"])
        for name, digest in policy.SECURITY_ASSETS.items():
            self.assertEqual(hashlib.sha256((directory / name).read_bytes()).hexdigest(), digest)
        self.assertIn('profile "crabot-sandbox-v1"', (directory / "apparmor.profile").read_text())

    def test_fixed_amd64_profile_is_selected_for_work_and_other_roles_use_the_baseline(self):
        directory = Path(__file__).with_name("security")
        with (
            patch.object(policy, "_security_asset", side_effect=lambda name: (directory / name).read_bytes()),
            patch.object(policy.os, "uname", return_value=types.SimpleNamespace(sysname="Linux", machine="x86_64")),
        ):
            self.assertEqual(policy._security_policy("work"), json.loads((directory / "seccomp-work-amd64.json").read_bytes()))
            for role in ("auxiliary", "infrastructure"):
                self.assertEqual(policy._security_policy(role), json.loads((directory / "seccomp-base.json").read_bytes()))
        for host in [types.SimpleNamespace(sysname="Darwin", machine="x86_64"), types.SimpleNamespace(sysname="Linux", machine="i686")]:
            with patch.object(policy.os, "uname", return_value=host):
                with self.assertRaisesRegex(RuntimeError, "unqualified"):
                    policy._security_policy("work")

    def test_asset_reader_enforces_fixed_bytes_and_root_file_metadata(self):
        original_fstat = policy.os.fstat
        directory_info = types.SimpleNamespace(st_mode=stat.S_IFDIR | 0o755, st_uid=0)
        with tempfile.TemporaryDirectory(prefix="crabot-security-") as temporary:
            root = Path(temporary).resolve(); (root / "security").mkdir()
            target = root / "security/seccomp-base.json"
            target.write_bytes((Path(__file__).with_name("security") / target.name).read_bytes())
            metadata = {"st_mode": stat.S_IFREG | 0o644, "st_uid": 0, "st_nlink": 1, "st_size": target.stat().st_size}
            def fstat(fd):
                original_fstat(fd)
                return types.SimpleNamespace(**metadata)
            with patch.object(policy, "__file__", str(root / "crabot_policy.py")), patch.object(Path, "lstat", return_value=directory_info), patch.object(policy.os, "fstat", side_effect=fstat):
                self.assertEqual(policy._security_asset(target.name), target.read_bytes())
                for field, value in (("st_uid", 62001), ("st_mode", stat.S_IFREG | 0o666), ("st_mode", stat.S_IFIFO | 0o600), ("st_nlink", 2), ("st_size", 65537)):
                    old = metadata[field]; metadata[field] = value
                    with self.subTest(field=field, value=value), self.assertRaises(RuntimeError): policy._security_asset(target.name)
                    metadata[field] = old
                target.write_text("{}")
                with self.assertRaisesRegex(RuntimeError, "digest"): policy._security_asset(target.name)
                target.unlink()
                with self.assertRaises(FileNotFoundError): policy._security_asset(target.name)

    def test_writable_ancestor_is_not_a_valid_installed_policy(self):
        with patch.object(Path, "lstat", return_value=types.SimpleNamespace(st_mode=stat.S_IFDIR | 0o777, st_uid=0)):
            with self.assertRaisesRegex(RuntimeError, "directory"): policy._security_asset("seccomp-base.json")


class ObjectCapacityTests(unittest.TestCase):
    def setUp(self):
        policy._object_capacity_original = None
        self.addCleanup(setattr, policy, "_object_capacity_original", None)
        self.boot = "b0000000-0000-4000-8000-000000000001"
        self.profile = {"version": 1, "producer": "opensandbox-1.2.1-crabot-v1", "max_work_slots": 2,
                        "max_control_slots": 2, "max_helpers": 2, "work_max_descendants": 12, "control_max_descendants": 4}
        self.files = {"/proc/sys/kernel/random/boot_id": self.boot}
        self.facts, self.inodes = {}, {}
        for role, unit, group, inode, maximum in [("platform", "crabot.slice", "/crabot.slice", "101", 96),
                ("infrastructure", "crabot-infra.slice", "/crabot.slice/crabot-infra.slice", "102", 16),
                ("helpers", "crabot-helpers.slice", "/crabot.slice/crabot-helpers.slice", "103", 8)]:
            self.profile[role] = {"parent": unit, "cgroup_path": group, "identity": {"boot_id": self.boot,
                "cgroup_inode": inode, "invocation_id": "a" * 32}, "max_descendants": maximum}
            self.files["/sys/fs/cgroup" + group + "/cgroup.max.descendants"] = str(maximum)
            self.files["/sys/fs/cgroup" + group + "/cgroup.stat"] = "nr_descendants 0\nnr_dying_descendants 0"
            self.inodes["/sys/fs/cgroup" + group] = int(inode)
            self.facts[unit] = {"Id": unit, "LoadState": "loaded", "Transient": "yes", "FragmentPath": "/run/systemd/transient/" + unit,
                               "ControlGroup": group, "InvocationID": "a" * 32, "Job": ""}
        def private(_path, maximum):
            self.assertEqual(maximum, 8192)
            return copy.deepcopy(self.profile), hashlib.sha256(json.dumps(self.profile, sort_keys=True).encode()).hexdigest()
        def query(args, **kwargs):
            self.assertEqual(args[:2], ["/usr/bin/systemctl", "show"])
            self.assertEqual(kwargs["timeout"], 5)
            return types.SimpleNamespace(stdout=("\n".join(k + "=" + v for k, v in self.facts[args[2]].items())).encode(), stderr=b"")
        def metadata(path):
            file = str(path).startswith("/run/systemd/transient/")
            return types.SimpleNamespace(st_mode=(stat.S_IFREG | 0o600) if file else (stat.S_IFDIR | 0o755),
                                         st_uid=0, st_nlink=1, st_size=10)
        mocks = [patch.object(policy, "platform", return_value={"object_capacity_file": "/root/state/object-capacity.json"}),
                 patch.object(policy, "_private_json", side_effect=private),
                 patch.object(policy, "_object_read", side_effect=lambda file: self.files[str(file)]),
                 patch.object(policy.subprocess, "run", side_effect=query), patch.object(Path, "resolve", lambda path, **_kwargs: path),
                 patch.object(Path, "lstat", side_effect=None, autospec=True),
                 patch.object(Path, "stat", autospec=True, side_effect=lambda path: types.SimpleNamespace(st_ino=self.inodes[str(path)]))]
        for mock in mocks:
            value = mock.start(); self.addCleanup(mock.stop)
            if mock.attribute == "lstat": value.side_effect = metadata

    def test_three_scopes_reserve_the_same_fixed_future_costs_as_root(self):
        for role, reserve in [("platform", 31), ("infrastructure", 5), ("helpers", 2)]:
            scope = self.profile[role]
            path = "/sys/fs/cgroup" + scope["cgroup_path"] + "/cgroup.stat"
            self.files[path] = f"nr_descendants 1\nnr_dying_descendants {scope['max_descendants'] - reserve - 1}"
            policy._object_capacity()
            self.files[path] = f"nr_descendants 1\nnr_dying_descendants {scope['max_descendants'] - reserve}"
            with self.subTest(role=role), self.assertRaisesRegex(RuntimeError, "exhausted"): policy._object_capacity()
            self.files[path] = "nr_descendants 0\nnr_dying_descendants 0"

    def test_unknown_counts_and_manager_replacement_cannot_be_accepted(self):
        path = "/sys/fs/cgroup/crabot.slice/cgroup.stat"
        for text in ["nr_descendants 0", "nr_descendants 0\nnr_descendants 0\nnr_dying_descendants 0",
                     "nr_descendants -1\nnr_dying_descendants 0", "nr_descendants 0\nnr_dying_descendants 9007199254740992"]:
            self.files[path] = text
            with self.subTest(text=text), self.assertRaises(RuntimeError): policy._object_capacity()
        self.files[path] = "nr_descendants 0\nnr_dying_descendants 0"
        self.facts["crabot.slice"]["InvocationID"] = "b" * 32
        with self.assertRaisesRegex(RuntimeError, "manager identity"): policy._object_capacity()

    def test_changed_capacity_source_is_not_silently_reloaded(self):
        policy._object_capacity(); self.profile["work_max_descendants"] = 20
        with self.assertRaisesRegex(RuntimeError, "source changed"): policy._object_capacity()


if __name__ == "__main__":
    unittest.main()
