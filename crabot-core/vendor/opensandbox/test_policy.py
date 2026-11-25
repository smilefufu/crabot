"""No Docker, privileged operations, or network. Real OS qualification is separate."""
import copy
import importlib.util
import json
from pathlib import Path
import sys
import threading
import types
import unittest
from unittest.mock import patch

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


class PolicyTests(unittest.TestCase):
    def setUp(self):
        self.plans = {domain: (plan(owner, domain), owner * 64) for owner, domain in zip("ab", DOMAINS)}
        self.platform = {"plans_directory": "/root/plans", "infrastructure": role("infra")}
        mock = patch.object(policy, "platform", return_value=self.platform)
        mock.start(); self.addCleanup(mock.stop)
        mock = patch.object(policy, "_private_json", side_effect=lambda file: copy.deepcopy(self.plans[str(file).removeprefix("/root/plans/domain-").removesuffix(".json")]))
        mock.start(); self.addCleanup(mock.stop)
        mock = patch.object(Path, "is_file", return_value=True)
        mock.start(); self.addCleanup(mock.stop)
        docker_types = types.ModuleType("docker.types")
        docker_types.LogConfig = lambda **kwargs: kwargs
        mock = patch.dict(sys.modules, {"docker": types.ModuleType("docker"), "docker.types": docker_types})
        mock.start(); self.addCleanup(mock.stop)
        self.addCleanup(policy.clear)

    def container(self, owner, domain):
        labels = {"crabot.domain_id": domain, "crabot.plan_sha256": owner * 64, "crabot.instance_id": owner,
                  "crabot.runtime_id": "runtime-" + owner, "crabot.commitment_id": "commit-" + owner, "opensandbox.io/id": domain}
        limits = role(owner)
        host = {"CgroupParent": limits["parent"], "Memory": limits["memory_bytes"], "MemorySwap": limits["memory_bytes"],
                "NanoCpus": limits["nano_cpus"], "PidsLimit": limits["pids"], "SecurityOpt": ["no-new-privileges=true"],
                "CapDrop": ["SYS_ADMIN"], "LogConfig": {"Type": "local", "Config": {"max-size": "1m", "max-file": "2"}}}
        return types.SimpleNamespace(reload=lambda: None, name="sandbox-" + domain,
                                     attrs={"Config": {"Labels": labels, "User": "62001:62001" if owner == "a" else "62002:62002"}, "HostConfig": host, "State": {"Pid": 0}})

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

    def test_security_log_and_actual_cgroup_readback_are_required(self):
        for change in [{"SecurityOpt": []}, {"CapAdd": ["SYS_ADMIN"]}, {"CapDrop": []}, {"LogConfig": {"Type": "json-file"}}]:
            container = self.container("a", DOMAINS[0]); container.attrs["HostConfig"].update(change)
            with self.assertRaises(RuntimeError): policy.verify(container, "work")
        container = self.container("a", DOMAINS[0]); container.attrs["State"]["Pid"] = 123
        with patch.object(Path, "read_text", autospec=True, side_effect=lambda file: "Uid:\t62001\t62001\t62001\t62001\n" if file.name == "status" else "0::/foreign.slice/docker-x.scope\n"):
            with self.assertRaisesRegex(RuntimeError, "escaped"): policy.verify(container, "work", running=True)


if __name__ == "__main__":
    unittest.main()
