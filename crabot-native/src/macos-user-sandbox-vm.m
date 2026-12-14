// Fixed ordinary-user VM carrier. Execution authorization remains with Core and the guest facility.
#import <Foundation/Foundation.h>
#import <Virtualization/Virtualization.h>
#import <CommonCrypto/CommonDigest.h>
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <math.h>
#include <poll.h>
#include <signal.h>
#include <string.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

static volatile sig_atomic_t cancelled = 0;
static void cancelRequest(int value) { (void)value; cancelled = 1; }
static void deadline(int value) { (void)value; _exit(3); }
static uint64_t clockMs(void) {
    struct timespec value = {0};
    if (clock_gettime(CLOCK_MONOTONIC, &value)) _exit(3);
    return (uint64_t)value.tv_sec * 1000 + (uint64_t)value.tv_nsec / 1000000;
}
static BOOL emit(NSDictionary *frame) {
    NSData *bytes = [NSJSONSerialization dataWithJSONObject:frame options:0 error:nil];
    return bytes && bytes.length <= 8192 && fwrite(bytes.bytes, 1, bytes.length, stdout) == bytes.length
        && fputc('\n', stdout) != EOF && fflush(stdout) == 0;
}
static NSDictionary *subject(void) {
    pid_t parent = getppid(); struct proc_bsdinfo info = {0};
    if (parent <= 1 || proc_pidinfo(parent, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) != sizeof(info)
        || info.pbi_uid != getuid() || getuid() != geteuid()) return nil;
    return @{ @"pid": @(getpid()), @"parent_pid": @(parent), @"owner_uid": @(getuid()),
        @"parent_started": [NSString stringWithFormat:@"%llu:%llu", (unsigned long long)info.pbi_start_tvsec, (unsigned long long)info.pbi_start_tvusec] };
}
static BOOL closed(id value, NSArray *fields) {
    return [value isKindOfClass:NSDictionary.class]
        && [[NSSet setWithArray:[value allKeys]] isEqualToSet:[NSSet setWithArray:fields]];
}
static BOOL integer(id value, uint64_t maximum) {
    return [value isKindOfClass:NSNumber.class] && CFGetTypeID((__bridge CFTypeRef)value) != CFBooleanGetTypeID()
        && isfinite([value doubleValue]) && [value doubleValue] >= 0 && floor([value doubleValue]) == [value doubleValue]
        && [value doubleValue] <= maximum;
}
static BOOL matches(id value, NSString *pattern) {
    if (![value isKindOfClass:NSString.class]) return NO;
    NSRange range = [value rangeOfString:pattern options:NSRegularExpressionSearch];
    return range.location == 0 && range.length == [value length];
}
static NSDictionary *readFrame(size_t *remaining, uint64_t timeout) {
    NSMutableData *data = [NSMutableData data]; uint64_t end = timeout ? clockMs() + timeout : UINT64_MAX;
    while (!cancelled && clockMs() < end && *remaining) {
        struct pollfd p = { .fd = STDIN_FILENO, .events = POLLIN | POLLHUP };
        int ready = poll(&p, 1, 100);
        if (ready < 0) { if (errno == EINTR) continue; return nil; }
        if (!ready) continue;
        unsigned char byte; ssize_t count = read(STDIN_FILENO, &byte, 1);
        if (count < 0 && errno == EINTR) continue;
        if (count != 1 || data.length >= 8192) return nil;
        --*remaining;
        if (byte == '\n') {
            if (![[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding]) return nil;
            id value = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
            return [value isKindOfClass:NSDictionary.class] ? value : nil;
        }
        [data appendBytes:&byte length:1];
    }
    return nil;
}
static BOOL fixedMaterial(int fd, NSString *expected) {
    struct stat before = {0}, after = {0}; int flags = fcntl(fd, F_GETFL);
    if (flags < 0 || (flags & O_ACCMODE) != O_RDONLY || fstat(fd, &before) || !S_ISREG(before.st_mode)
        || before.st_nlink != 1 || (before.st_uid != 0 && before.st_uid != getuid()) || before.st_mode & 0022
        || before.st_size <= 0 || before.st_size > 512ll * 1024 * 1024) return NO;
    CC_SHA256_CTX hash; CC_SHA256_Init(&hash); unsigned char buffer[65536]; off_t offset = 0;
    while (offset < before.st_size) {
        ssize_t count = pread(fd, buffer, sizeof(buffer), offset);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return NO;
        CC_SHA256_Update(&hash, buffer, (CC_LONG)count); offset += count;
    }
    unsigned char bytes[CC_SHA256_DIGEST_LENGTH]; CC_SHA256_Final(bytes, &hash);
    NSMutableString *digest = [NSMutableString string];
    for (NSUInteger i = 0; i < sizeof(bytes); ++i) [digest appendFormat:@"%02x", bytes[i]];
    return fstat(fd, &after) == 0 && before.st_dev == after.st_dev && before.st_ino == after.st_ino
        && before.st_size == after.st_size && before.st_mtimespec.tv_sec == after.st_mtimespec.tv_sec
        && before.st_mtimespec.tv_nsec == after.st_mtimespec.tv_nsec && [digest isEqual:expected];
}
static BOOL privateDisk(NSDictionary *value) {
    if (!closed(value, @[@"device", @"inode", @"bytes"]) || !matches(value[@"device"], @"^[1-9][0-9]*$")
        || !matches(value[@"inode"], @"^[1-9][0-9]*$") || !integer(value[@"bytes"], 9007199254740991ull)) return NO;
    struct stat s = {0}; int flags = fcntl(5, F_GETFL);
    if (flags < 0 || (flags & O_ACCMODE) != O_RDWR || fstat(5, &s) || !S_ISREG(s.st_mode)
        || s.st_uid != getuid() || s.st_nlink != 1 || s.st_mode & 0077 || s.st_size <= 0) return NO;
    return [[NSString stringWithFormat:@"%llu", (unsigned long long)s.st_dev] isEqual:value[@"device"]]
        && [[NSString stringWithFormat:@"%llu", (unsigned long long)s.st_ino] isEqual:value[@"inode"]]
        && (uint64_t)s.st_size == [value[@"bytes"] unsignedLongLongValue] && flock(5, LOCK_EX | LOCK_NB) == 0;
}
static BOOL parentPipe(NSDictionary *original) {
    uid_t uid; gid_t gid; pid_t parent = 0; socklen_t length = sizeof(parent);
    return getpeereid(6, &uid, &gid) == 0 && uid == getuid()
        && getsockopt(6, SOL_LOCAL, LOCAL_PEERPID, &parent, &length) == 0
        && length == sizeof(parent) && parent == [original[@"parent_pid"] intValue];
}

@interface TerminalRecord : NSObject
@property(copy) NSDictionary *original;
@property(copy) NSString *started;
@property(copy) NSString *boot;
@property struct stat file;
@property BOOL attempted;
- (instancetype)initWithSubject:(NSDictionary *)original;
- (BOOL)matchesFile:(NSDictionary *)value;
- (BOOL)writeEvent:(NSString *)event vmID:(NSString *)vmID;
@end

@implementation TerminalRecord
- (BOOL)inspect:(struct stat *)value size:(off_t)size {
    int flags = fcntl(7, F_GETFL);
    return flags >= 0 && (flags & O_ACCMODE) == O_RDWR && !(flags & O_APPEND) && fstat(7, value) == 0
        && S_ISREG(value->st_mode) && value->st_uid == getuid() && value->st_nlink == 1
        && (value->st_mode & 07777) == 0600 && value->st_size == size;
}
- (instancetype)initWithSubject:(NSDictionary *)original {
    if (!(self = [super init]) || !original || getuid() == 0 || getuid() != geteuid()) return nil;
    struct stat file = {0}; struct proc_bsdinfo own = {0}; char boot[37] = {0}; size_t length = sizeof(boot);
    if (![self inspect:&file size:0] || proc_pidinfo(getpid(), PROC_PIDTBSDINFO, 0, &own, sizeof(own)) != sizeof(own)
        || own.pbi_uid != getuid() || sysctlbyname("kern.bootsessionuuid", boot, &length, NULL, 0)
        || length != sizeof(boot) || boot[36] || strnlen(boot, sizeof(boot)) != 36) return nil;
    for (int fd = 3; fd <= 6; ++fd) {
        struct stat other = {0};
        if (!fstat(fd, &other) && other.st_dev == file.st_dev && other.st_ino == file.st_ino) return nil;
    }
    self.original = original; self.file = file;
    self.started = [NSString stringWithFormat:@"%llu:%llu", (unsigned long long)own.pbi_start_tvsec, (unsigned long long)own.pbi_start_tvusec];
    self.boot = [[NSString alloc] initWithBytes:boot length:36 encoding:NSUTF8StringEncoding].lowercaseString;
    if (!matches(self.boot, @"^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$")) return nil;
    return self;
}
- (BOOL)current:(struct stat *)value size:(off_t)size {
    struct stat original = self.file;
    return [self inspect:value size:size] && value->st_dev == original.st_dev && value->st_ino == original.st_ino;
}
- (BOOL)matchesFile:(NSDictionary *)value {
    struct stat current = {0}; struct stat original = self.file;
    return closed(value, @[@"device", @"inode"]) && [self current:&current size:0]
        && [[NSString stringWithFormat:@"%llu", (unsigned long long)original.st_dev] isEqual:value[@"device"]]
        && [[NSString stringWithFormat:@"%llu", (unsigned long long)original.st_ino] isEqual:value[@"inode"]];
}
- (BOOL)writeEvent:(NSString *)event vmID:(NSString *)vmID {
    if (self.attempted) return NO;
    self.attempted = YES;
    struct stat before = {0}, after = {0}; struct stat original = self.file;
    if (![self current:&before size:0] || before.st_mtimespec.tv_sec != original.st_mtimespec.tv_sec
        || before.st_mtimespec.tv_nsec != original.st_mtimespec.tv_nsec || before.st_ctimespec.tv_sec != original.st_ctimespec.tv_sec
        || before.st_ctimespec.tv_nsec != original.st_ctimespec.tv_nsec) return NO;
    NSData *bytes = [NSJSONSerialization dataWithJSONObject:@{ @"version": @1, @"event": event,
        @"vm_id": vmID ?: NSNull.null, @"subject": self.original, @"started": self.started, @"host_boot_id": self.boot } options:0 error:nil];
    if (!bytes || !bytes.length || bytes.length > 8192 || pwrite(7, bytes.bytes, bytes.length, 0) != (ssize_t)bytes.length
        || ftruncate(7, bytes.length) || fsync(7) || ![self current:&after size:bytes.length]) return NO;
    unsigned char observed[8192];
    return pread(7, observed, bytes.length, 0) == (ssize_t)bytes.length && memcmp(observed, bytes.bytes, bytes.length) == 0
        && [self current:&after size:bytes.length];
}
@end

@interface Carrier : NSObject <VZVirtualMachineDelegate>
@property(strong) VZVirtualMachine *vm;
@property(strong) VZVirtioSocketConnection *connection;
@property(copy) NSString *vmID;
@property BOOL closing;
@property BOOL failed;
@property BOOL connecting;
@property BOOL forcing;
@property uint64_t connectDeadline;
@property(strong) dispatch_source_t watcher;
@property(strong) TerminalRecord *terminal;
- (void)stop;
- (void)fail:(NSString *)code;
- (void)finish;
- (void)forceStop;
- (void)connect;
@end

@implementation Carrier
- (void)fail:(NSString *)code {
    if (!self.failed) { self.failed = YES; emit(@{ @"version": @1, @"event": @"failed", @"vm_id": self.vmID ?: NSNull.null, @"code": code }); }
    [self stop];
}
- (void)finish {
    if (!self.vm || self.vm.state != VZVirtualMachineStateStopped) return;
    if (!self.closing) alarm(10);
    self.closing = YES;
    if (![self.terminal writeEvent:@"stopped" vmID:self.vmID]) {
        if (!self.failed) emit(@{ @"version": @1, @"event": @"failed", @"vm_id": self.vmID, @"code": @"VM_STOP_UNKNOWN" });
        _exit(3);
    }
    emit(@{ @"version": @1, @"event": @"stopped", @"vm_id": self.vmID });
    _exit(self.failed ? 1 : 0);
}
- (void)forceStop {
    if (self.vm.state == VZVirtualMachineStateStopped) { [self finish]; return; }
    if (self.forcing || !self.vm.canStop) return;
    self.forcing = YES;
    [self.vm stopWithCompletionHandler:^(NSError *error) {
        if (!error && self.vm.state == VZVirtualMachineStateStopped) [self finish];
        else [self fail:@"VM_STOP_UNKNOWN"];
    }];
}
- (void)stop {
    if (self.closing) return;
    self.closing = YES; alarm(25);
    if (self.vm.state == VZVirtualMachineStateStopped) { [self finish]; return; }
    if (self.vm.canRequestStop) [self.vm requestStopWithError:nil];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 15ll * NSEC_PER_SEC), dispatch_get_main_queue(), ^{ [self forceStop]; });
}
- (void)guestDidStopVirtualMachine:(VZVirtualMachine *)vm { (void)vm; [self finish]; }
- (void)virtualMachine:(VZVirtualMachine *)vm didStopWithError:(NSError *)error {
    (void)vm; (void)error; [self fail:@"VM_STOP_UNKNOWN"]; [self finish];
}
- (void)bridge {
    int host = dup(6), guest = dup(self.connection.fileDescriptor);
    if (host < 0 || guest < 0) { if (host >= 0) close(host); if (guest >= 0) close(guest); [self fail:@"VSOCK_UNAVAILABLE"]; return; }
    for (int i = 0; i < 2; ++i) {
        int fd = i ? guest : host, flags = fcntl(fd, F_GETFL);
        if (flags < 0 || fcntl(fd, F_SETFL, flags | O_NONBLOCK) || fcntl(fd, F_SETNOSIGPIPE, 1)) {
            close(host); close(guest); [self fail:@"VSOCK_UNAVAILABLE"]; return;
        }
    }
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        unsigned char buffers[2][65536]; size_t size[2] = {0}, offset[2] = {0}; int descriptors[2] = {host, guest};
        BOOL broken = NO;
        while (!self.closing && !broken) {
            struct pollfd p[2];
            for (int i = 0; i < 2; ++i) p[i] = (struct pollfd){ .fd = descriptors[i],
                .events = (!size[i] ? POLLIN : 0) | (size[1-i] ? POLLOUT : 0) };
            int ready = poll(p, 2, 100);
            if (ready < 0) { if (errno == EINTR) continue; break; }
            for (int i = 0; i < 2 && !broken; ++i) {
                if (p[i].revents & (POLLERR | POLLNVAL | POLLHUP)) { broken = YES; break; }
                if (p[i].revents & POLLOUT) {
                    int source = 1-i; ssize_t n = write(descriptors[i], buffers[source] + offset[source], size[source]);
                    if (n > 0) { size[source] -= n; offset[source] += n; if (!size[source]) offset[source] = 0; }
                    else if (n == 0 || (errno != EAGAIN && errno != EINTR)) broken = YES;
                }
                if (p[i].revents & POLLIN) {
                    ssize_t n = read(descriptors[i], buffers[i], sizeof(buffers[i]));
                    if (n > 0) { size[i] = n; offset[i] = 0; }
                    else if (n == 0 || (errno != EAGAIN && errno != EINTR)) broken = YES;
                }
            }
        }
        close(host); close(guest);
        if (!self.closing) dispatch_async(dispatch_get_main_queue(), ^{ [self fail:@"CONTROL_LOST"]; });
    });
}
- (void)connect {
    if (self.closing) return;
    if (clockMs() >= self.connectDeadline) { [self fail:@"VSOCK_UNAVAILABLE"]; return; }
    VZVirtioSocketDevice *device = (VZVirtioSocketDevice *)self.vm.socketDevices.firstObject;
    [device connectToPort:43871 completionHandler:^(VZVirtioSocketConnection *connection, NSError *error) {
        (void)error;
        if (self.closing) return;
        if (!connection) {
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 250ll * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{ [self connect]; });
            return;
        }
        if (connection.destinationPort != 43871 || connection.fileDescriptor < 0) {
            [connection close]; [self fail:@"VSOCK_UNAVAILABLE"]; return;
        }
        self.connection = connection;
        if (!emit(@{ @"version": @1, @"event": @"connected", @"vm_id": self.vmID })) { [self fail:@"CONTROL_LOST"]; return; }
        [self bridge];
    }];
}
@end

static Carrier *carrier;
int main(int argc, const char *argv[]) {
    @autoreleasepool {
        BOOL probe = argc == 2 && strcmp(argv[1], "--probe") == 0;
        if (argc != 1 && !probe) return 2;
        signal(SIGPIPE, SIG_IGN); signal(SIGTERM, cancelRequest); signal(SIGINT, cancelRequest); signal(SIGALRM, deadline);
        NSDictionary *original = subject(); BOOL available = original && getuid() != 0 && VZVirtualMachine.isSupported;
        if (!original) return 2;
        if (!probe) alarm(10);
        TerminalRecord *terminal = probe ? nil : [[TerminalRecord alloc] initWithSubject:original];
        if (!emit(@{ @"version": @1, @"event": @"ready", @"available": @(available), @"subject": original })) {
            [terminal writeEvent:@"not_started" vmID:nil]; return 2;
        }
        if (probe) return 0;
        if (!available) { emit(@{ @"version": @1, @"event": @"failed", @"vm_id": NSNull.null, @"code": @"VIRTUALIZATION_UNAVAILABLE" }); [terminal writeEvent:@"not_started" vmID:nil]; return 2; }
        if (!terminal) { emit(@{ @"version": @1, @"event": @"failed", @"vm_id": NSNull.null, @"code": @"INVALID_CONFIGURATION" }); return 2; }
        alarm(10); size_t remaining = 16384;
        NSDictionary *input = readFrame(&remaining, 5000);
        BOOL valid = closed(input, @[@"version", @"command", @"vm_id", @"parent_started", @"cpu_count", @"memory_bytes", @"kernel_sha256", @"initrd_sha256", @"disk", @"terminal"])
            && integer(input[@"version"], 1) && [input[@"version"] intValue] == 1 && [input[@"command"] isEqual:@"configure"]
            && matches(input[@"vm_id"], @"^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$")
            && [input[@"parent_started"] isEqual:original[@"parent_started"]]
            && integer(input[@"cpu_count"], VZVirtualMachineConfiguration.maximumAllowedCPUCount)
            && [input[@"cpu_count"] unsignedLongLongValue] >= VZVirtualMachineConfiguration.minimumAllowedCPUCount
            && integer(input[@"memory_bytes"], MIN(VZVirtualMachineConfiguration.maximumAllowedMemorySize, NSProcessInfo.processInfo.physicalMemory))
            && [input[@"memory_bytes"] unsignedLongLongValue] >= VZVirtualMachineConfiguration.minimumAllowedMemorySize
            && [input[@"memory_bytes"] unsignedLongLongValue] % (1024 * 1024) == 0
            && matches(input[@"kernel_sha256"], @"^[0-9a-f]{64}$") && matches(input[@"initrd_sha256"], @"^[0-9a-f]{64}$")
            && [original isEqual:subject()] && parentPipe(original) && [terminal matchesFile:input[@"terminal"]]
            && fixedMaterial(3, input[@"kernel_sha256"]) && fixedMaterial(4, input[@"initrd_sha256"]) && privateDisk(input[@"disk"]);
        if (!valid) { emit(@{ @"version": @1, @"event": @"failed", @"vm_id": NSNull.null, @"code": @"INVALID_CONFIGURATION" }); [terminal writeEvent:@"not_started" vmID:nil]; return 2; }
        VZLinuxBootLoader *loader = [[VZLinuxBootLoader alloc] initWithKernelURL:[NSURL fileURLWithPath:@"/dev/fd/3"]];
        loader.initialRamdiskURL = [NSURL fileURLWithPath:@"/dev/fd/4"];
        loader.commandLine = @"rdinit=/init apparmor=1 security=apparmor cgroup_no_v1=all cloud-init=disabled crabot.mac_guest=1";
        NSError *error = nil;
        VZDiskImageStorageDeviceAttachment *disk = [[VZDiskImageStorageDeviceAttachment alloc] initWithURL:[NSURL fileURLWithPath:@"/dev/fd/5"] readOnly:NO
            cachingMode:VZDiskImageCachingModeAutomatic synchronizationMode:VZDiskImageSynchronizationModeFull error:&error];
        VZVirtualMachineConfiguration *config = [[VZVirtualMachineConfiguration alloc] init];
        config.platform = [[VZGenericPlatformConfiguration alloc] init]; config.bootLoader = loader;
        config.CPUCount = [input[@"cpu_count"] unsignedIntegerValue]; config.memorySize = [input[@"memory_bytes"] unsignedLongLongValue];
        config.storageDevices = disk ? @[[[VZVirtioBlockDeviceConfiguration alloc] initWithAttachment:disk]] : @[];
        config.entropyDevices = @[[[VZVirtioEntropyDeviceConfiguration alloc] init]];
        config.socketDevices = @[[[VZVirtioSocketDeviceConfiguration alloc] init]];
        config.networkDevices = @[]; config.directorySharingDevices = @[]; config.serialPorts = @[];
        if (!disk || ![config validateWithError:&error]) { emit(@{ @"version": @1, @"event": @"failed", @"vm_id": input[@"vm_id"], @"code": @"INVALID_CONFIGURATION" }); [terminal writeEvent:@"not_started" vmID:input[@"vm_id"]]; return 2; }
        carrier = [[Carrier alloc] init]; carrier.vmID = input[@"vm_id"]; carrier.terminal = terminal;
        carrier.vm = [[VZVirtualMachine alloc] initWithConfiguration:config]; carrier.vm.delegate = carrier;
        carrier.watcher = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
        dispatch_source_set_timer(carrier.watcher, DISPATCH_TIME_NOW, 100ll * NSEC_PER_MSEC, 10ll * NSEC_PER_MSEC);
        dispatch_source_set_event_handler(carrier.watcher, ^{
            if (cancelled || ![original isEqual:subject()]) [carrier fail:@"CONTROL_LOST"];
            else if (carrier.connecting && !carrier.connection && clockMs() >= carrier.connectDeadline) [carrier fail:@"VSOCK_UNAVAILABLE"];
        });
        dispatch_resume(carrier.watcher); alarm(60);
        [carrier.vm startWithCompletionHandler:^(NSError *failure) {
            if (failure) { [carrier fail:@"VM_START_FAILED"]; return; }
            if (carrier.closing) { [carrier forceStop]; return; }
            alarm(0);
            if (!emit(@{ @"version": @1, @"event": @"running", @"vm_id": carrier.vmID,
                @"cpu_count": @(config.CPUCount), @"memory_bytes": @(config.memorySize) })) [carrier fail:@"CONTROL_LOST"];
        }];
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
            size_t budget = remaining;
            while (!carrier.closing) {
                NSDictionary *request = readFrame(&budget, 0);
                dispatch_async(dispatch_get_main_queue(), ^{
                    if (carrier.closing) return;
                    if (!request) { [carrier fail:@"CONTROL_LOST"]; return; }
                    if (!closed(request, @[@"version", @"command", @"vm_id"]) || !integer(request[@"version"], 1)
                        || [request[@"version"] intValue] != 1 || ![request[@"vm_id"] isEqual:carrier.vmID]) { [carrier fail:@"INVALID_CONFIGURATION"]; return; }
                    if ([request[@"command"] isEqual:@"stop"]) { [carrier stop]; return; }
                    if (![request[@"command"] isEqual:@"connect"] || carrier.connecting || carrier.vm.state != VZVirtualMachineStateRunning) { [carrier fail:@"INVALID_CONFIGURATION"]; return; }
                    carrier.connecting = YES; carrier.connectDeadline = clockMs() + 60000; [carrier connect];
                });
                if (!request) break;
            }
        });
        dispatch_main();
    }
}
