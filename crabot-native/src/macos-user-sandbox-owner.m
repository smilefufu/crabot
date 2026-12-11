// Fixed local owner authentication only. No settings writes or reusable receipts.
#import <Foundation/Foundation.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <Security/AuthSession.h>
#import <SystemConfiguration/SystemConfiguration.h>
#include <bsm/audit.h>
#include <libproc.h>
#include <errno.h>
#include <math.h>
#include <poll.h>
#include <signal.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

static volatile sig_atomic_t cancelled = 0;
static void cancelRequest(int value) { (void)value; cancelled = 1; }
static void hardDeadline(int value) { (void)value; _exit(2); }
static uint64_t clockMs(clockid_t which) {
    struct timespec value = {0};
    if (clock_gettime(which, &value) != 0) return 0;
    return (uint64_t)value.tv_sec * 1000 + (uint64_t)value.tv_nsec / 1000000;
}
static BOOL emit(NSDictionary *frame) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:frame options:0 error:nil];
    if (!data || data.length > 8192) return NO;
    return fwrite(data.bytes, 1, data.length, stdout) == data.length && fputc('\n', stdout) != EOF && fflush(stdout) == 0;
}

static NSDictionary *subject(BOOL *usable) {
    uid_t uid = getuid(), console = (uid_t)-1; gid_t group = (gid_t)-1;
    CFStringRef name = SCDynamicStoreCopyConsoleUser(NULL, &console, &group);
    BOOL localOwner = name && !CFEqual(name, CFSTR("loginwindow")) && console == uid;
    if (name) CFRelease(name);
    auditinfo_addr_t audit = {0};
    int auditResult = getaudit_addr(&audit, sizeof(audit));
    SecuritySessionId session = 0; SessionAttributeBits flags = 0;
    OSStatus securityResult = SessionGetInfo(callerSecuritySession, &session, &flags);
    pid_t parent = getppid(); struct proc_bsdinfo info = {0};
    if (parent <= 1 || proc_pidinfo(parent, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) != sizeof(info)) return nil;
    *usable = uid != 0 && uid == geteuid() && localOwner && auditResult == 0 && audit.ai_auid == uid
        && securityResult == errSecSuccess && session == audit.ai_asid && (flags & sessionHasGraphicAccess)
        && !(flags & sessionIsRemote) && info.pbi_uid == uid;
    return @{ @"pid": @(getpid()), @"parent_pid": @(parent),
              @"parent_started": [NSString stringWithFormat:@"%llu:%llu", (unsigned long long)info.pbi_start_tvsec, (unsigned long long)info.pbi_start_tvusec],
              @"owner_uid": @(uid), @"audit_session": @(audit.ai_asid), @"security_session": @(session) };
}

static NSData *readRequest(void) {
    NSMutableData *data = [NSMutableData data]; uint64_t start = clockMs(CLOCK_MONOTONIC);
    if (!start) return nil;
    uint64_t end = start + 5000;
    while (!cancelled && clockMs(CLOCK_MONOTONIC) < end) {
        struct pollfd descriptor = { .fd = STDIN_FILENO, .events = POLLIN | POLLHUP };
        int ready = poll(&descriptor, 1, 50);
        if (ready < 0) { if (errno == EINTR) continue; return nil; }
        if (!ready) continue;
        unsigned char bytes[1024]; ssize_t size = read(STDIN_FILENO, bytes, sizeof(bytes));
        if (size == 0) return data;
        if (size < 0) { if (errno == EINTR) continue; return nil; }
        if (data.length + (NSUInteger)size > 8192) return nil;
        [data appendBytes:bytes length:(NSUInteger)size];
    }
    return nil;
}

static BOOL integer(id value, uint64_t maximum) {
    return [value isKindOfClass:NSNumber.class] && CFGetTypeID((__bridge CFTypeRef)value) != CFBooleanGetTypeID()
        && isfinite([value doubleValue]) && [value doubleValue] >= 0
        && floor([value doubleValue]) == [value doubleValue] && [value doubleValue] <= maximum;
}

static NSDictionary *decode(NSData *data) {
    if (!data) return nil;
    NSString *line = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    if (!line) return nil;
    if ([line hasSuffix:@"\n"]) line = [line substringToIndex:line.length - 1];
    if ([line rangeOfCharacterFromSet:NSCharacterSet.newlineCharacterSet].location != NSNotFound) return nil;
    id value = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![value isKindOfClass:NSDictionary.class] || [value count] != 5
        || ![[NSSet setWithArray:[value allKeys]] isEqualToSet:[NSSet setWithArray:@[@"version", @"purpose", @"challenge_sha256", @"owner_uid", @"expires_at"]]]
        || !integer(value[@"version"], 1) || [value[@"version"] intValue] != 1
        || ![value[@"purpose"] isEqual:@"disable_user_sandbox"]
        || !integer(value[@"owner_uid"], UINT32_MAX - 1) || ![value[@"owner_uid"] unsignedIntValue]
        || !integer(value[@"expires_at"], 9007199254740991ull)) return nil;
    id digest = value[@"challenge_sha256"];
    if (![digest isKindOfClass:NSString.class] || [digest length] != 64
        || [digest rangeOfCharacterFromSet:[[NSCharacterSet characterSetWithCharactersInString:@"0123456789abcdef"] invertedSet]].location != NSNotFound) return nil;
    return value;
}

static NSString *authenticate(NSDictionary *request, NSDictionary *original, BOOL available) {
    if ([request[@"owner_uid"] unsignedIntValue] != getuid()) return @"denied";
    uint64_t wall = clockMs(CLOCK_REALTIME), expires = [request[@"expires_at"] unsignedLongLongValue];
    if (!wall || expires <= wall) return @"expired";
    if (expires - wall > 60000) return @"denied";
    if (cancelled) return @"cancelled";
    BOOL current = NO; NSDictionary *before = subject(&current);
    if (!available || !current || ![original isEqualToDictionary:before]) return @"unavailable";
    LAContext *context = [[LAContext alloc] init]; context.touchIDAuthenticationAllowableReuseDuration = 0;
    NSError *error = nil;
    if (![context canEvaluatePolicy:LAPolicyDeviceOwnerAuthentication error:&error]) { [context invalidate]; return @"unavailable"; }
    if (cancelled) { [context invalidate]; return @"cancelled"; }
    if (clockMs(CLOCK_REALTIME) >= expires) { [context invalidate]; return @"expired"; }
    BOOL eligible = NO; NSDictionary *readySubject = subject(&eligible);
    if (!eligible || ![original isEqualToDictionary:readySubject]) { [context invalidate]; return @"unavailable"; }
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    __block BOOL success = NO; __block NSInteger code = 0;
    uint64_t deadline = clockMs(CLOCK_MONOTONIC) + expires - wall;
    [context evaluatePolicy:LAPolicyDeviceOwnerAuthentication
            localizedReason:@"确认关闭 Crabot 沙盒保护。请仅在已阅读后台风险说明、主动发起本次关闭时验证。关闭后 Agent 将直接在本机运行。"
                      reply:^(BOOL allowed, NSError *failure) { success = allowed; code = failure.code; dispatch_semaphore_signal(done); }];
    BOOL completed = NO; NSString *stopped = nil;
    while (!(completed = dispatch_semaphore_wait(done, DISPATCH_TIME_NOW) == 0)) {
        if (cancelled) { stopped = @"cancelled"; break; }
        if (getppid() != [original[@"parent_pid"] intValue]) { stopped = @"unavailable"; break; }
        if (clockMs(CLOCK_MONOTONIC) >= deadline || clockMs(CLOCK_REALTIME) >= expires) { stopped = @"expired"; break; }
        usleep(20000);
    }
    [context invalidate];
    if (stopped) {
        if (!completed) dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC));
        return stopped;
    }
    if (cancelled) return @"cancelled";
    if (clockMs(CLOCK_MONOTONIC) >= deadline || clockMs(CLOCK_REALTIME) >= expires) return @"expired";
    BOOL unchanged = NO; NSDictionary *after = subject(&unchanged);
    if (!unchanged || ![original isEqualToDictionary:after]) return @"unavailable";
    if (success) return @"authenticated";
    if (code == LAErrorUserCancel || code == LAErrorAppCancel || code == LAErrorSystemCancel) return @"cancelled";
    if (code == LAErrorAuthenticationFailed || code == LAErrorUserFallback) return @"denied";
    return @"unavailable";
}

int main(int argc, char **argv) {
    BOOL probe = argc == 2 && strcmp(argv[1], "--probe") == 0;
    if (argc != 1 && !probe) return 2;
    struct sigaction action = {0}; action.sa_handler = cancelRequest; sigemptyset(&action.sa_mask);
    sigaction(SIGTERM, &action, NULL); sigaction(SIGINT, &action, NULL);
    action.sa_handler = hardDeadline; sigaction(SIGALRM, &action, NULL); alarm(10);
    @autoreleasepool {
        BOOL available = NO; NSDictionary *original = subject(&available);
        if (!original) return 2;
        if (available) {
            LAContext *context = [[LAContext alloc] init]; NSError *error = nil;
            available = [context canEvaluatePolicy:LAPolicyDeviceOwnerAuthentication error:&error]; [context invalidate];
        }
        if (!emit(@{ @"version": @1, @"stage": @"ready", @"available": available ? @YES : @NO, @"subject": original })) return 2;
        if (probe) return 0;
        NSDictionary *request = decode(readRequest()); if (!request) return 2;
        alarm(65);
        NSString *outcome = authenticate(request, original, available);
        return emit(@{ @"version": @1, @"stage": @"result", @"challenge_sha256": request[@"challenge_sha256"],
                       @"outcome": outcome, @"subject": original }) ? 0 : 2;
    }
}
