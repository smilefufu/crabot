"""Read-only accounting for physically identified members of one original MXC work."""
import ctypes as C
import errno
from functools import cache
import os
import struct
import sys
import time
from typing import NamedTuple


class ResourceUnverified(RuntimeError):
    pass


def unverified():
    raise ResourceUnverified("MAC_SEATBELT_RESOURCES_UNVERIFIED")


@cache
def libproc():
    if sys.platform != "darwin" or not os.getuid() or os.getuid() != os.geteuid():
        unverified()
    lib = C.CDLL("/usr/lib/libproc.dylib", use_errno=True)
    lib.proc_pidinfo.argtypes = [C.c_int, C.c_int, C.c_uint64, C.c_void_p, C.c_int]
    lib.proc_listchildpids.argtypes = [C.c_int, C.c_void_p, C.c_int]
    lib.proc_pid_rusage.argtypes = [C.c_int, C.c_int, C.c_void_p]
    return lib


def kernel_integer(key):
    if sys.platform != "darwin" or key not in (b"kern.memorystatus_vm_pressure_level", b"kern.maxproc"):
        unverified()
    sysctl = C.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True).sysctlbyname
    sysctl.argtypes = [C.c_char_p, C.c_void_p, C.POINTER(C.c_size_t), C.c_void_p, C.c_size_t]
    value, size = C.c_int(), C.c_size_t(C.sizeof(C.c_int))
    if sysctl(key, C.byref(value), C.byref(size), None, 0) or size.value != C.sizeof(value) or value.value < 0:
        unverified()
    return value.value


def pressure_permits_work():
    try:
        return kernel_integer(b"kern.memorystatus_vm_pressure_level") == 1
    except (OSError, ResourceUnverified):
        return False


def kernel_process(pid):
    # Apple's proc_bsdinfo. PROC_PIDTBSDINFO identifies one specific original generation, without reading arguments.
    layout = struct.Struct("=12I48s6I2Q")
    buf = C.create_string_buffer(layout.size)
    C.set_errno(0)
    count = libproc().proc_pidinfo(pid, 3, 0, buf, len(buf))
    if not count and C.get_errno() == errno.ESRCH:
        return None
    if count != layout.size:
        unverified()
    raw = layout.unpack(buf)
    if raw[3] != pid or raw[-2] <= 0 or not 0 <= raw[-1] < 1000000:
        unverified()
    return {"pid": pid, "parent": raw[4], "uid": raw[5], "started": f"{raw[-2]}:{raw[-1]}"}


class MachTimebase(C.Structure):
    _fields_ = [("numer", C.c_uint32), ("denom", C.c_uint32)]


@cache
def mach_timebase():
    read = C.CDLL("/usr/lib/libSystem.B.dylib").mach_timebase_info
    read.argtypes = [C.POINTER(MachTimebase)]
    value = MachTimebase()
    if read(C.byref(value)) or not value.numer or not value.denom:
        unverified()
    return value.numer, value.denom


class DarwinWorkKernel:
    identify = staticmethod(kernel_process)

    def __init__(self):
        maximum = kernel_integer(b"kern.maxproc")
        if maximum < 2:
            unverified()
        # The extra slot distinguishes a complete answer from a filled/truncated buffer.
        self.pids = (C.c_int * (maximum + 1))()

    @staticmethod
    def cpu_nanoseconds(ticks):
        numer, denom = mach_timebase()
        return ticks * numer // denom

    def children(self, pid):
        C.set_errno(0)
        count = libproc().proc_listchildpids(pid, self.pids, C.sizeof(self.pids))
        if count < 0 or count >= len(self.pids) or (not count and C.get_errno() not in (0, errno.ESRCH)):
            unverified()
        found = tuple(self.pids[:count])
        if len(set(found)) != count or any(child <= 1 or child == pid for child in found):
            unverified()
        return found

    @staticmethod
    def usage(pid):
        # Apple's rusage_info_v2. Count physical footprint and the two raw user/system CPU counters of this process.
        layout = struct.Struct("=16s18Q")
        buf = C.create_string_buffer(layout.size)
        if libproc().proc_pid_rusage(pid, 2, buf):
            unverified()
        counters = layout.unpack(buf)
        return counters[8], counters[1] + counters[2]


class KnownUsage(NamedTuple):
    processes: int
    physical_bytes: int
    cpu_time: int

    def exceeds(self, pids, memory_bytes):
        return self.processes > pids or self.physical_bytes > memory_bytes


def same_birth(original, actual):
    return actual is not None and all(original[k] == actual[k] for k in ("pid", "uid", "started"))


class OriginalWorkResources:
    """Known members give a lower bound. Falling below the limit or an empty tree never authorizes new work or a refund."""

    def __init__(self, kernel, owner, root):
        if (owner["uid"] != os.getuid() or root["uid"] != owner["uid"] or root["parent"] != owner["pid"]
                or root["pid"] == owner["pid"] or kernel.identify(root["pid"]) != root
                or kernel.identify(owner["pid"]) != owner):
            unverified()
        self.kernel, self.owner = kernel, owner.copy()
        self.cpu_baseline = None
        self.known = {item["pid"]: item.copy() for item in (owner, root)}

    def _live(self, original):
        pid = original["pid"]
        actual = self.kernel.identify(pid)
        if actual is None or (actual["pid"] == pid and actual["started"] != original["started"]):
            if pid == self.owner["pid"]:
                unverified()
            if same_birth(original, self.known.get(pid)):
                self.known.pop(pid)
            return False
        if not same_birth(original, actual):
            unverified()
        return True

    def sample_known(self, stop_at=None, *, cpu_counters=None):
        kernel = self.kernel
        self._live(self.owner)
        pending = self.known.copy()
        visited = set()
        usage = KnownUsage(0, 0, 0)
        while pending:
            pid, original = pending.popitem()
            identity = (pid, original["started"])
            if identity in visited:
                continue
            if not self._live(original):
                continue
            visited.add(identity)
            try:
                physical, cpu = kernel.usage(pid)
                # The original holder is charged but its unrelated children are never enrolled.
                children = () if pid == self.owner["pid"] else kernel.children(pid)
            except (OSError, ResourceUnverified):
                if not self._live(original):
                    continue
                raise
            verified = 0
            for child_pid in children:
                child = kernel.identify(child_pid)
                if child is None:
                    continue
                if child["parent"] != pid or child["uid"] != self.owner["uid"]:
                    unverified()
                if not self._live(original):
                    # A child listed across a vanished parent generation cannot be newly enrolled.
                    if self._live(child) and not same_birth(child, self.known.get(child_pid)):
                        unverified()
                    continue
                if not self._live(child):
                    continue
                self.known[child_pid] = child.copy()
                pending[child_pid] = child
                verified += 1
                if stop_at is not None and verified >= stop_at[0]:
                    return KnownUsage(verified + 1, physical, cpu)
            if not self._live(original):
                continue
            if cpu_counters is not None:
                cpu_counters[identity] = cpu
            usage = KnownUsage(usage.processes + 1, usage.physical_bytes + physical, usage.cpu_time + cpu)
            if stop_at is not None and usage.exceeds(*stop_at):
                break
        return usage

    def requires_stop(self, pids, memory_bytes, nano_cpus):
        try:
            started = time.monotonic_ns()
            counters = {}
            if self.sample_known((pids, memory_bytes), cpu_counters=counters).exceeds(pids, memory_bytes):
                return True
            finished = time.monotonic_ns()
            if finished < started:
                unverified()
            if self.cpu_baseline is None:
                self.kernel.cpu_nanoseconds(0)  # Verify the clock before the original source can be offered.
                self.cpu_baseline = started, counters
                return False
            before, baseline = self.cpu_baseline
            if started < before:
                unverified()
            # Start-to-finish bounds the time between both readings for every original member.
            elapsed = finished - before
            if elapsed < 250_000_000:
                # Keep existing baselines and start counting newly seen members within this same interval.
                self.cpu_baseline = before, {birth: baseline.get(birth, total) for birth, total in counters.items()}
                return False
            ticks = 0
            for birth, total in counters.items():
                change = total - baseline.get(birth, total)
                if change < 0:
                    unverified()
                ticks += change
            self.cpu_baseline = started, counters
            return self.kernel.cpu_nanoseconds(ticks) * 1_000_000_000 > nano_cpus * elapsed
        except (OSError, ResourceUnverified):
            return True
