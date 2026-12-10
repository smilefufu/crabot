import Foundation
import Virtualization

#if arch(x86_64)
let architecture = "x86_64"
#elseif arch(arm64)
let architecture = "arm64"
#else
let architecture = "other"
#endif

let host = ProcessInfo.processInfo
let result: [String: Any] = [
    "scope": "Read-only host capability; no VM created and no product qualification",
    "architecture": architecture,
    "os": host.operatingSystemVersionString,
    "logical_cpus": host.processorCount,
    "host_memory_bytes": host.physicalMemory,
    "virtualization_supported": VZVirtualMachine.isSupported,
    "minimum_guest_cpus": VZVirtualMachineConfiguration.minimumAllowedCPUCount,
    "maximum_guest_cpus": VZVirtualMachineConfiguration.maximumAllowedCPUCount,
    "minimum_guest_memory_bytes": VZVirtualMachineConfiguration.minimumAllowedMemorySize,
    "maximum_guest_memory_bytes": VZVirtualMachineConfiguration.maximumAllowedMemorySize,
]
let data = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
print(String(decoding: data, as: UTF8.self))
