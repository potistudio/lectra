// macOS native permission dialogs (AVFoundation, CoreGraphics, ApplicationServices,
// Core Audio Tap) and macOS 14.2+ Core Audio Process Tap for Zoom-only audio capture
// (SPEC-01 §2, §3.3).
//
// Compiled by build.rs with ARC (`-fobjc-arc`). Every 14.2+ API is guarded by `@available`, so
// the object also links when the Rust deployment target is older (e.g. `cargo test`).
//
// Threading:
// - Prompting APIs that present UI (`CGRequestScreenCaptureAccess`,
//   `AXIsProcessTrustedWithOptions`) run on the main queue (dispatch_async + bounded wait, so a
//   busy/absent main run loop can never deadlock the caller).
// - `AVCaptureDevice requestAccessForMediaType:` is thread-safe; its completion handler runs on
//   an arbitrary queue and is awaited from the (background) caller thread.
// - The Core Audio IOProc runs on a realtime HAL thread: it never allocates, locks or messages
//   Objective-C objects; it only reads plain C fields of `LectraTapRT`.

#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <AVFoundation/AVFoundation.h>
#import <CoreAudio/AudioHardwareTapping.h>
#import <CoreAudio/CATapDescription.h>
#import <CoreAudio/CoreAudio.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>

#include <dlfcn.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/sysctl.h>
#include <unistd.h>

/// Returned by `lectra_macos_request_audio_capture_permission` when the OS is older than 14.2.
#define LECTRA_ERR_UNSUPPORTED_OS (-1)

// ---------------------------------------------------------------------- main-thread helper

/// Run `block` on the main thread and wait at most `timeout_ms` for its result. Runs inline when
/// already on the main thread. On timeout returns `fallback` (the block still runs later; its
/// result is then discarded safely because `result` is a heap-allocated `__block` variable).
static int32_t lectra_run_on_main(int32_t (^block)(void), int32_t fallback, uint32_t timeout_ms) {
    if ([NSThread isMainThread]) {
        return block();
    }
    __block int32_t result = fallback;
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    dispatch_async(dispatch_get_main_queue(), ^{
        result = block();
        dispatch_semaphore_signal(sem);
    });
    int64_t ns = (int64_t)timeout_ms * (int64_t)NSEC_PER_MSEC;
    if (dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, ns)) != 0) {
        return fallback;
    }
    return result;
}

// ---------------------------------------------------------------------- permissions

int32_t lectra_macos_mic_auth_status(void) {
    @autoreleasepool {
        return (int32_t)[AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
    }
}

/// Request microphone permission with macOS's native OS dialog and wait up to `timeout_ms`
/// for the user's answer. Must be called from a background thread; on the main thread it only
/// triggers the dialog and returns the current status without waiting (never blocks the UI).
int32_t lectra_macos_request_mic_permission(uint32_t timeout_ms) {
    @autoreleasepool {
        AVAuthorizationStatus current = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
        if (current != AVAuthorizationStatusNotDetermined) {
            return (int32_t)current;
        }
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        // Atomic: written by the completion handler queue, read by this thread.
        __block atomic_int answer = -1; // -1 = pending, 0 = denied, 1 = granted
        [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio
                                 completionHandler:^(BOOL granted) {
                                     atomic_store(&answer, granted ? 1 : 0);
                                     dispatch_semaphore_signal(sem);
                                 }];
        if (![NSThread isMainThread] && timeout_ms > 0) {
            int64_t ns = (int64_t)timeout_ms * (int64_t)NSEC_PER_MSEC;
            dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, ns));
        }
        int a = atomic_load(&answer);
        if (a == 1) {
            return (int32_t)AVAuthorizationStatusAuthorized;
        }
        if (a == 0) {
            return (int32_t)AVAuthorizationStatusDenied;
        }
        return (int32_t)[AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
    }
}

int32_t lectra_macos_screen_capture_preflight(void) {
    return CGPreflightScreenCaptureAccess() ? 1 : 0;
}

/// Trigger macOS's native Screen Recording permission dialog and register Lectra in
/// System Settings > Privacy & Security > Screen & System Audio Recording. Returns 1 only when
/// access is already effective (macOS applies a new grant after the app is relaunched).
int32_t lectra_macos_request_screen_capture_permission(void) {
    if (CGPreflightScreenCaptureAccess()) {
        return 1;
    }
    return lectra_run_on_main(^int32_t(void) {
        return CGRequestScreenCaptureAccess() ? 1 : 0;
    }, 0, 5000);
}

/// "System Audio Recording" state without showing UI: 0 = granted, 1 = denied, 2 = not decided,
/// -1 = unreadable. No public API reports it, so this looks up TCC's private preflight at run time
/// and degrades to -1 if a macOS release drops it.
int32_t lectra_macos_audio_capture_preflight(void) {
    static int (*preflight)(CFStringRef, CFDictionaryRef) = NULL;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        void *tcc = dlopen("/System/Library/PrivateFrameworks/TCC.framework/Versions/A/TCC", RTLD_NOW);
        if (tcc != NULL) {
            preflight = (int (*)(CFStringRef, CFDictionaryRef))dlsym(tcc, "TCCAccessPreflight");
        }
    });
    return preflight != NULL ? (int32_t)preflight(CFSTR("kTCCServiceAudioCapture"), NULL) : -1;
}

int32_t lectra_macos_accessibility_preflight(void) {
    return AXIsProcessTrusted() ? 1 : 0;
}

/// Trigger macOS's native Accessibility permission dialog via AXIsProcessTrustedWithOptions
/// (`kAXTrustedCheckOptionPrompt: YES`) and register Lectra in System Settings > Accessibility.
int32_t lectra_macos_request_accessibility_permission(void) {
    if (AXIsProcessTrusted()) {
        return 1;
    }
    return lectra_run_on_main(^int32_t(void) {
        @autoreleasepool {
            NSDictionary *opts = @{(__bridge NSString *)kAXTrustedCheckOptionPrompt: @YES};
            return AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)opts) ? 1 : 0;
        }
    }, 0, 5000);
}

// ---------------------------------------------------------------------- Core Audio helpers

static OSStatus lectra_noop_io_proc(
    AudioObjectID inDevice,
    const AudioTimeStamp *inNow,
    const AudioBufferList *inInputData,
    const AudioTimeStamp *inInputTime,
    AudioBufferList *outOutputData,
    const AudioTimeStamp *inOutputTime,
    void *inClientData
) {
    (void)inDevice;
    (void)inNow;
    (void)inInputData;
    (void)inInputTime;
    (void)outOutputData;
    (void)inOutputTime;
    (void)inClientData;
    return noErr;
}

static AudioObjectPropertyAddress lectra_global_addr(AudioObjectPropertySelector selector) {
    AudioObjectPropertyAddress addr = {
        selector,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain,
    };
    return addr;
}

static NSString *lectra_tap_uid(AudioObjectID tapID) {
    AudioObjectPropertyAddress addr = lectra_global_addr(kAudioTapPropertyUID);
    CFStringRef uidRef = NULL;
    UInt32 size = sizeof(uidRef);
    OSStatus st = AudioObjectGetPropertyData(tapID, &addr, 0, NULL, &size, &uidRef);
    if (st != noErr || uidRef == NULL) {
        return nil;
    }
    return (__bridge_transfer NSString *)uidRef;
}

/// Private, tap-only aggregate device (no hardware sub-device, so no microphone of a headset
/// can leak into the Zoom track). The tap's own clock drives the device.
static OSStatus lectra_create_tap_aggregate(NSString *tapUID, AudioObjectID *outAggID) {
    @autoreleasepool {
        NSString *aggUID = [NSString stringWithFormat:@"app.lectra.tap.%@", [[NSUUID UUID] UUIDString]];
        NSDictionary *tapDict = @{
            @kAudioSubTapUIDKey: tapUID,
            @kAudioSubTapDriftCompensationKey: @YES,
        };
        NSDictionary *aggDesc = @{
            @kAudioAggregateDeviceNameKey: @"Lectra Zoom Audio Tap",
            @kAudioAggregateDeviceUIDKey: aggUID,
            @kAudioAggregateDeviceIsPrivateKey: @YES,
            @kAudioAggregateDeviceIsStackedKey: @NO,
            @kAudioAggregateDeviceTapAutoStartKey: @YES,
            @kAudioAggregateDeviceTapListKey: @[tapDict],
        };
        return AudioHardwareCreateAggregateDevice((__bridge CFDictionaryRef)aggDesc, outAggID);
    }
}

/// Trigger macOS 14.2+'s native "System Audio Recording Only" (`NSAudioCaptureUsageDescription`)
/// permission dialog by creating and briefly starting a private Core Audio process tap whose
/// samples are discarded. Returns 0 when the probe ran (dialog shown or access already decided),
/// `LECTRA_ERR_UNSUPPORTED_OS` before macOS 14.2, or the failing OSStatus.
int32_t lectra_macos_request_audio_capture_permission(void) {
    @autoreleasepool {
        if (@available(macOS 14.2, *)) {
            CATapDescription *desc = [[CATapDescription alloc] initStereoGlobalTapButExcludeProcesses:@[]];
            desc.name = @"Lectra Audio Capture Permission";
            desc.privateTap = YES;
            desc.muteBehavior = CATapUnmuted;

            AudioObjectID tapID = kAudioObjectUnknown;
            OSStatus st = AudioHardwareCreateProcessTap(desc, &tapID);
            if (st != noErr || tapID == kAudioObjectUnknown) {
                return st != noErr ? (int32_t)st : (int32_t)kAudioHardwareUnspecifiedError;
            }
            NSString *tapUID = lectra_tap_uid(tapID);
            AudioObjectID aggID = kAudioObjectUnknown;
            AudioDeviceIOProcID procID = NULL;
            OSStatus result = noErr;
            if (tapUID == nil) {
                result = kAudioHardwareUnspecifiedError;
            } else {
                st = lectra_create_tap_aggregate(tapUID, &aggID);
                if (st != noErr || aggID == kAudioObjectUnknown) {
                    result = st != noErr ? st : kAudioHardwareUnspecifiedError;
                } else {
                    st = AudioDeviceCreateIOProcID(aggID, lectra_noop_io_proc, NULL, &procID);
                    if (st == noErr && procID != NULL) {
                        // Starting I/O is what makes TCC show the dialog.
                        st = AudioDeviceStart(aggID, procID);
                        if (st == noErr) {
                            usleep(250 * 1000);
                            AudioDeviceStop(aggID, procID);
                        } else {
                            result = st;
                        }
                        AudioDeviceDestroyIOProcID(aggID, procID);
                    } else {
                        result = st != noErr ? st : kAudioHardwareUnspecifiedError;
                    }
                    AudioHardwareDestroyAggregateDevice(aggID);
                }
            }
            AudioHardwareDestroyProcessTap(tapID);
            return (int32_t)result;
        }
        return LECTRA_ERR_UNSUPPORTED_OS;
    }
}

// ---------------------------------------------------------------------- Zoom PID discovery

static pid_t lectra_parent_pid(pid_t pid) {
    struct kinfo_proc info;
    size_t len = sizeof(info);
    int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, pid};
    if (sysctl(mib, 4, &info, &len, NULL, 0) != 0 || len == 0) {
        return 0;
    }
    return info.kp_eproc.e_ppid;
}

static bool lectra_is_pid_in_tree(pid_t pid, pid_t root_pid) {
    if (root_pid <= 1 || pid <= 1) {
        return false;
    }
    pid_t cur = pid;
    for (int depth = 0; depth < 8 && cur > 1; depth++) {
        if (cur == root_pid) {
            return true;
        }
        pid_t parent = lectra_parent_pid(cur);
        if (parent == cur || parent <= 0) {
            break;
        }
        cur = parent;
    }
    return false;
}

static NSString *lectra_process_bundle_id(AudioObjectID procObj) {
    AudioObjectPropertyAddress addr = lectra_global_addr(kAudioProcessPropertyBundleID);
    CFStringRef bid = NULL;
    UInt32 size = sizeof(bid);
    if (AudioObjectGetPropertyData(procObj, &addr, 0, NULL, &size, &bid) != noErr || bid == NULL) {
        return nil;
    }
    return (__bridge_transfer NSString *)bid;
}

static pid_t lectra_process_pid(AudioObjectID procObj) {
    AudioObjectPropertyAddress addr = lectra_global_addr(kAudioProcessPropertyPID);
    pid_t pid = 0;
    UInt32 size = sizeof(pid);
    if (AudioObjectGetPropertyData(procObj, &addr, 0, NULL, &size, &pid) != noErr) {
        return 0;
    }
    return pid;
}

/// Zoom Workplace main app (`us.zoom.xos`) and its helpers (`us.zoom.CptHost`,
/// `us.zoom.ZoomAudioDevice`-adjacent helpers, `us.zoom.xos.*`): all share the `us.zoom.` prefix.
static bool lectra_is_zoom_bundle_id(NSString *bundleId) {
    if (bundleId.length == 0) {
        return false;
    }
    NSString *lower = [bundleId lowercaseString];
    return [lower isEqualToString:@"us.zoom.xos"] || [lower hasPrefix:@"us.zoom."];
}

/// Copy of the HAL process object list (caller frees). `*out_count` = 0 on failure.
static AudioObjectID *lectra_copy_process_objects(UInt32 *out_count) {
    *out_count = 0;
    AudioObjectPropertyAddress addr = lectra_global_addr(kAudioHardwarePropertyProcessObjectList);
    UInt32 dataSize = 0;
    if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &addr, 0, NULL, &dataSize) != noErr || dataSize == 0) {
        return NULL;
    }
    AudioObjectID *list = (AudioObjectID *)calloc(dataSize / sizeof(AudioObjectID) + 1, sizeof(AudioObjectID));
    if (!list) {
        return NULL;
    }
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, 0, NULL, &dataSize, list) != noErr) {
        free(list);
        return NULL;
    }
    *out_count = dataSize / sizeof(AudioObjectID);
    return list;
}

/// Find the running Zoom app's PID on macOS, or 0 if Zoom is not running.
uint32_t lectra_macos_find_zoom_pid(void) {
    @autoreleasepool {
        // NSRunningApplication is documented as thread safe; this is a fresh snapshot.
        NSArray<NSRunningApplication *> *apps =
            [NSRunningApplication runningApplicationsWithBundleIdentifier:@"us.zoom.xos"];
        pid_t best = 0;
        for (NSRunningApplication *app in apps) {
            if (app.terminated) {
                continue;
            }
            pid_t pid = app.processIdentifier;
            if (pid > 0 && (best == 0 || pid < best)) {
                best = pid;
            }
        }
        if (best > 0) {
            return (uint32_t)best;
        }
        // Fallback: inspect the CoreAudio process list for any us.zoom.* process.
        UInt32 count = 0;
        AudioObjectID *list = lectra_copy_process_objects(&count);
        for (UInt32 i = 0; i < count; i++) {
            if (lectra_is_zoom_bundle_id(lectra_process_bundle_id(list[i]))) {
                pid_t pid = lectra_process_pid(list[i]);
                if (pid > 0 && (best == 0 || pid < best)) {
                    best = pid;
                }
            }
        }
        free(list);
        return best > 0 ? (uint32_t)best : 0;
    }
}

/// Zoom's meeting helper (`CptHost`, started with a meeting) is running.
bool lectra_macos_zoom_meeting_host_running(void) {
    @autoreleasepool {
        for (NSRunningApplication *app in
             [NSRunningApplication runningApplicationsWithBundleIdentifier:@"us.zoom.CptHost"]) {
            if (!app.terminated) {
                return true;
            }
        }
        return false;
    }
}

/// HAL process objects of Zoom: any `us.zoom.*` bundle, or any process whose ancestor is the
/// Zoom root PID (helpers without a bundle ID). Never includes Lectra itself.
static NSArray<NSNumber *> *lectra_find_zoom_process_objects(uint32_t target_pid) {
    NSMutableArray<NSNumber *> *matched = [NSMutableArray array];
    pid_t self_pid = getpid();
    UInt32 count = 0;
    AudioObjectID *list = lectra_copy_process_objects(&count);
    for (UInt32 i = 0; i < count; i++) {
        AudioObjectID obj = list[i];
        pid_t pid = lectra_process_pid(obj);
        if (pid == self_pid) {
            continue;
        }
        if (lectra_is_zoom_bundle_id(lectra_process_bundle_id(obj)) || lectra_is_pid_in_tree(pid, (pid_t)target_pid)) {
            [matched addObject:@(obj)];
        }
    }
    free(list);
    if (matched.count == 0 && target_pid > 0) {
        AudioObjectPropertyAddress trans = lectra_global_addr(kAudioHardwarePropertyTranslatePIDToProcessObject);
        pid_t pid = (pid_t)target_pid;
        AudioObjectID procObj = kAudioObjectUnknown;
        UInt32 outSize = sizeof(procObj);
        if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &trans, sizeof(pid), &pid, &outSize, &procObj) == noErr
            && procObj != kAudioObjectUnknown) {
            [matched addObject:@(procObj)];
        }
    }
    // Stable order so set comparisons are cheap.
    [matched sortUsingSelector:@selector(compare:)];
    return matched;
}

// ---------------------------------------------------------------------- Zoom Process Tap

typedef void (*lectra_audio_cb)(
    void *ctx,
    const float *samples,
    uint32_t frame_count,
    uint32_t sample_rate,
    uint16_t channels
);

enum LectraSampleKind {
    LECTRA_SAMPLE_F32 = 0,
    LECTRA_SAMPLE_F64 = 1,
    LECTRA_SAMPLE_I16 = 2,
    LECTRA_SAMPLE_I24 = 3,
    LECTRA_SAMPLE_I32 = 4,
    LECTRA_SAMPLE_UNSUPPORTED = 5,
};

/// Max interleaved channels delivered to Rust, and frames converted per callback chunk.
#define LECTRA_MAX_CHANNELS 16u
#define LECTRA_CHUNK_FRAMES 2048u

/// Realtime-safe state read by the IOProc (plain C only).
typedef struct LectraTapRT {
    uint32_t sample_rate;
    uint16_t channels; // channels per frame announced at start (fallback only)
    int sample_kind;   // enum LectraSampleKind
    bool big_endian;
    lectra_audio_cb cb;
    void *ctx;
    atomic_bool stopped;
    float scratch[LECTRA_CHUNK_FRAMES * LECTRA_MAX_CHANNELS];
} LectraTapRT;

@interface LectraTapState : NSObject {
@public
    LectraTapRT *rt;
}
@property(nonatomic) AudioObjectID tapID;
@property(nonatomic) AudioObjectID aggID;
@property(nonatomic) AudioDeviceIOProcID procID;
@property(nonatomic) uint32_t targetPid;
@property(nonatomic, strong) CATapDescription *desc API_AVAILABLE(macos(14.2));
@property(nonatomic, copy) NSArray<NSNumber *> *processes;
@property(nonatomic, strong) dispatch_queue_t queue;
@property(nonatomic, copy) AudioObjectPropertyListenerBlock listener;
@end

@implementation LectraTapState
- (void)dealloc {
    free(rt);
}
@end

static inline float lectra_read_sample(const uint8_t *p, int kind, bool big_endian) {
    switch (kind) {
        case LECTRA_SAMPLE_F32: {
            uint32_t u;
            memcpy(&u, p, 4);
            if (big_endian) u = __builtin_bswap32(u);
            float f;
            memcpy(&f, &u, 4);
            return f;
        }
        case LECTRA_SAMPLE_F64: {
            uint64_t u;
            memcpy(&u, p, 8);
            if (big_endian) u = __builtin_bswap64(u);
            double d;
            memcpy(&d, &u, 8);
            return (float)d;
        }
        case LECTRA_SAMPLE_I16: {
            uint16_t u;
            memcpy(&u, p, 2);
            if (big_endian) u = __builtin_bswap16(u);
            return (float)(int16_t)u / 32768.0f;
        }
        case LECTRA_SAMPLE_I24: {
            int32_t v = big_endian ? ((int32_t)p[0] << 16) | ((int32_t)p[1] << 8) | p[2]
                                   : ((int32_t)p[2] << 16) | ((int32_t)p[1] << 8) | p[0];
            if (v & 0x800000) v -= 0x1000000;
            return (float)v / 8388608.0f;
        }
        case LECTRA_SAMPLE_I32: {
            uint32_t u;
            memcpy(&u, p, 4);
            if (big_endian) u = __builtin_bswap32(u);
            return (float)((double)(int32_t)u / 2147483648.0);
        }
        default:
            return 0.0f;
    }
}

static inline uint32_t lectra_bytes_per_sample(int kind) {
    switch (kind) {
        case LECTRA_SAMPLE_F64: return 8;
        case LECTRA_SAMPLE_I16: return 2;
        case LECTRA_SAMPLE_I24: return 3;
        case LECTRA_SAMPLE_UNSUPPORTED: return 0;
        default: return 4;
    }
}

/// Classify a linear-PCM stream format (`mBitsPerChannel` with packed samples).
static int lectra_classify_format(const AudioStreamBasicDescription *asbd) {
    if (asbd->mFormatID != kAudioFormatLinearPCM) {
        return LECTRA_SAMPLE_UNSUPPORTED;
    }
    bool is_float = (asbd->mFormatFlags & kAudioFormatFlagIsFloat) != 0;
    UInt32 bits = asbd->mBitsPerChannel;
    if (is_float) {
        if (bits == 32) return LECTRA_SAMPLE_F32;
        if (bits == 64) return LECTRA_SAMPLE_F64;
        return LECTRA_SAMPLE_UNSUPPORTED;
    }
    if (bits == 16) return LECTRA_SAMPLE_I16;
    if (bits == 24) return LECTRA_SAMPLE_I24;
    if (bits == 32) return LECTRA_SAMPLE_I32;
    return LECTRA_SAMPLE_UNSUPPORTED;
}

static OSStatus lectra_tap_io_proc(
    AudioObjectID inDevice,
    const AudioTimeStamp *inNow,
    const AudioBufferList *inInputData,
    const AudioTimeStamp *inInputTime,
    AudioBufferList *outOutputData,
    const AudioTimeStamp *inOutputTime,
    void *inClientData
) {
    (void)inDevice;
    (void)inNow;
    (void)inInputTime;
    (void)outOutputData;
    (void)inOutputTime;

    LectraTapRT *rt = (LectraTapRT *)inClientData;
    if (!rt || atomic_load_explicit(&rt->stopped, memory_order_acquire) || !inInputData
        || inInputData->mNumberBuffers == 0 || !rt->cb) {
        return noErr;
    }
    const int kind = rt->sample_kind;
    const uint32_t bps = lectra_bytes_per_sample(kind);
    if (bps == 0) {
        return noErr;
    }

    // Total interleaved channels across all buffers (non-interleaved = one buffer per channel).
    uint32_t total_ch = 0;
    uint32_t frames = UINT32_MAX;
    for (UInt32 b = 0; b < inInputData->mNumberBuffers; b++) {
        const AudioBuffer *buf = &inInputData->mBuffers[b];
        uint32_t nch = buf->mNumberChannels > 0 ? buf->mNumberChannels : 1;
        total_ch += nch;
        uint32_t f = (buf->mData && buf->mDataByteSize > 0) ? buf->mDataByteSize / (bps * nch) : 0;
        if (f < frames) frames = f;
    }
    if (frames == 0 || frames == UINT32_MAX || total_ch == 0) {
        return noErr;
    }
    const uint32_t out_ch = total_ch > LECTRA_MAX_CHANNELS ? LECTRA_MAX_CHANNELS : total_ch;

    // Fast path: one interleaved native-endian float32 buffer is handed over without copying.
    if (inInputData->mNumberBuffers == 1 && kind == LECTRA_SAMPLE_F32 && !rt->big_endian
        && total_ch <= LECTRA_MAX_CHANNELS) {
        rt->cb(rt->ctx, (const float *)inInputData->mBuffers[0].mData, frames, rt->sample_rate, (uint16_t)total_ch);
        return noErr;
    }

    // General path: convert/interleave in fixed-size chunks (no allocation on the HAL thread).
    for (uint32_t start = 0; start < frames; start += LECTRA_CHUNK_FRAMES) {
        uint32_t n = frames - start;
        if (n > LECTRA_CHUNK_FRAMES) n = LECTRA_CHUNK_FRAMES;
        uint32_t ch_base = 0;
        for (UInt32 b = 0; b < inInputData->mNumberBuffers && ch_base < out_ch; b++) {
            const AudioBuffer *buf = &inInputData->mBuffers[b];
            uint32_t nch = buf->mNumberChannels > 0 ? buf->mNumberChannels : 1;
            const uint8_t *base = (const uint8_t *)buf->mData;
            for (uint32_t c = 0; c < nch && ch_base + c < out_ch; c++) {
                for (uint32_t f = 0; f < n; f++) {
                    size_t idx = ((size_t)(start + f) * nch + c) * bps;
                    rt->scratch[(size_t)f * out_ch + ch_base + c] = lectra_read_sample(base + idx, kind, rt->big_endian);
                }
            }
            ch_base += nch;
        }
        rt->cb(rt->ctx, rt->scratch, n, rt->sample_rate, (uint16_t)out_ch);
    }
    return noErr;
}

static void write_err(char *buf, size_t cap, const char *msg) {
    if (buf && cap > 0) {
        snprintf(buf, cap, "%s", msg ? msg : "unknown CoreAudio error");
    }
}

/// Input stream format of the aggregate device (what the IOProc actually receives).
static bool lectra_aggregate_input_format(AudioObjectID aggID, AudioStreamBasicDescription *out) {
    AudioObjectPropertyAddress streamsAddr = {
        kAudioDevicePropertyStreams,
        kAudioObjectPropertyScopeInput,
        kAudioObjectPropertyElementMain,
    };
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(aggID, &streamsAddr, 0, NULL, &size) != noErr || size < sizeof(AudioStreamID)) {
        return false;
    }
    AudioStreamID streams[16];
    if (size > sizeof(streams)) size = sizeof(streams);
    if (AudioObjectGetPropertyData(aggID, &streamsAddr, 0, NULL, &size, streams) != noErr || size < sizeof(AudioStreamID)) {
        return false;
    }
    AudioObjectPropertyAddress fmtAddr = lectra_global_addr(kAudioStreamPropertyVirtualFormat);
    UInt32 asbdSize = sizeof(*out);
    return AudioObjectGetPropertyData(streams[0], &fmtAddr, 0, NULL, &asbdSize, out) == noErr && out->mSampleRate > 0.0;
}

/// Re-scope the tap when Zoom starts/stops audio helper processes (e.g. joining computer audio
/// after the recording started). Runs on the state's serial queue, never on the HAL I/O thread.
static void lectra_tap_refresh_processes(LectraTapState *state) API_AVAILABLE(macos(14.2)) {
    if (!state || atomic_load_explicit(&state->rt->stopped, memory_order_acquire)) {
        return;
    }
    @autoreleasepool {
        NSArray<NSNumber *> *procs = lectra_find_zoom_process_objects(state.targetPid);
        if (procs.count == 0 || [procs isEqualToArray:state.processes]) {
            return;
        }
        CATapDescription *desc = state.desc;
        desc.processes = procs;
        AudioObjectPropertyAddress addr = lectra_global_addr(kAudioTapPropertyDescription);
        OSStatus st = AudioObjectSetPropertyData(state.tapID, &addr, 0, NULL, sizeof(desc), &desc);
        if (st == noErr) {
            state.processes = procs;
        } else {
            fprintf(stderr, "lectra: cannot update Zoom tap process list (OSStatus %d)\n", (int)st);
        }
    }
}

static void lectra_tap_teardown(LectraTapState *state) API_AVAILABLE(macos(14.2)) {
    atomic_store_explicit(&state->rt->stopped, true, memory_order_release);
    if (state.listener && state.queue) {
        AudioObjectPropertyAddress addr = lectra_global_addr(kAudioHardwarePropertyProcessObjectList);
        AudioObjectRemovePropertyListenerBlock(kAudioObjectSystemObject, &addr, state.queue, state.listener);
        // Drain a refresh that may already be running on the queue.
        dispatch_sync(state.queue, ^{});
        state.listener = nil;
    }
    if (state.aggID != kAudioObjectUnknown && state.procID != NULL) {
        // Synchronous: the IOProc is not running and will not be called after these return.
        AudioDeviceStop(state.aggID, state.procID);
        AudioDeviceDestroyIOProcID(state.aggID, state.procID);
        state.procID = NULL;
    }
    if (state.aggID != kAudioObjectUnknown) {
        AudioHardwareDestroyAggregateDevice(state.aggID);
        state.aggID = kAudioObjectUnknown;
    }
    if (state.tapID != kAudioObjectUnknown) {
        AudioHardwareDestroyProcessTap(state.tapID);
        state.tapID = kAudioObjectUnknown;
    }
}

/// Start capturing only Zoom's audio. On success returns an opaque handle (release it with
/// `lectra_macos_tap_stop`) and writes the delivered sample rate / channel count; `cb` is then
/// called on the HAL I/O thread with interleaved float32 frames until stopped.
void *lectra_macos_tap_start(
    uint32_t target_pid,
    lectra_audio_cb cb,
    void *ctx,
    uint32_t *out_sample_rate,
    uint16_t *out_channels,
    char *err_buf,
    size_t err_cap
) {
    @autoreleasepool {
        if (@available(macOS 14.2, *)) {
            if (!cb) {
                write_err(err_buf, err_cap, "no audio callback");
                return NULL;
            }
            NSArray<NSNumber *> *procs = lectra_find_zoom_process_objects(target_pid);
            if (procs.count == 0) {
                write_err(
                    err_buf,
                    err_cap,
                    "Zoom の音声プロセスが見つかりません。Zoom で会議音声に参加してから開始してください / No Zoom audio process found; join meeting audio in Zoom first"
                );
                return NULL;
            }

            CATapDescription *desc = [[CATapDescription alloc] initStereoMixdownOfProcesses:procs];
            desc.name = @"Lectra Zoom Audio Tap";
            desc.privateTap = YES;
            desc.muteBehavior = CATapUnmuted; // the user keeps hearing Zoom normally

            AudioObjectID tapID = kAudioObjectUnknown;
            OSStatus st = AudioHardwareCreateProcessTap(desc, &tapID);
            if (st != noErr || tapID == kAudioObjectUnknown) {
                char tmp[512];
                snprintf(
                    tmp,
                    sizeof(tmp),
                    "Zoom の音声を取り込めません (OSStatus %d)。システム設定 > プライバシーとセキュリティ > 画面収録とシステムオーディオ録音 で Lectra を許可してください / Core Audio Process Tap failed (OSStatus %d); allow Lectra under System Settings > Privacy & Security > Screen & System Audio Recording",
                    (int)st,
                    (int)st
                );
                write_err(err_buf, err_cap, tmp);
                return NULL;
            }

            LectraTapState *state = [[LectraTapState alloc] init];
            state->rt = (LectraTapRT *)calloc(1, sizeof(LectraTapRT));
            if (!state->rt) {
                AudioHardwareDestroyProcessTap(tapID);
                write_err(err_buf, err_cap, "out of memory");
                return NULL;
            }
            atomic_init(&state->rt->stopped, false);
            state.tapID = tapID;
            state.aggID = kAudioObjectUnknown;
            state.targetPid = target_pid;
            state.desc = desc;
            state.processes = procs;

            NSString *tapUID = lectra_tap_uid(tapID);
            if (tapUID == nil) {
                lectra_tap_teardown(state);
                write_err(err_buf, err_cap, "Core Audio tap UID unavailable");
                return NULL;
            }

            AudioObjectID aggID = kAudioObjectUnknown;
            st = lectra_create_tap_aggregate(tapUID, &aggID);
            if (st != noErr || aggID == kAudioObjectUnknown) {
                lectra_tap_teardown(state);
                char tmp[256];
                snprintf(tmp, sizeof(tmp), "cannot create Core Audio tap aggregate device (OSStatus %d)", (int)st);
                write_err(err_buf, err_cap, tmp);
                return NULL;
            }
            state.aggID = aggID;

            // The aggregate's input stream format is what the IOProc receives (it can differ
            // from the tap's own format); fall back to the tap format.
            AudioStreamBasicDescription asbd;
            memset(&asbd, 0, sizeof(asbd));
            bool have_fmt = lectra_aggregate_input_format(aggID, &asbd);
            if (!have_fmt) {
                UInt32 asbdSize = sizeof(asbd);
                AudioObjectPropertyAddress fmtAddr = lectra_global_addr(kAudioTapPropertyFormat);
                have_fmt = AudioObjectGetPropertyData(tapID, &fmtAddr, 0, NULL, &asbdSize, &asbd) == noErr
                    && asbd.mSampleRate > 0.0;
            }
            LectraTapRT *rt = state->rt;
            rt->sample_rate = 48000;
            rt->channels = 2;
            rt->sample_kind = LECTRA_SAMPLE_F32;
            rt->big_endian = false;
            if (have_fmt) {
                rt->sample_rate = (uint32_t)(asbd.mSampleRate + 0.5);
                if (asbd.mChannelsPerFrame > 0) {
                    rt->channels = (uint16_t)(asbd.mChannelsPerFrame > LECTRA_MAX_CHANNELS ? LECTRA_MAX_CHANNELS : asbd.mChannelsPerFrame);
                }
                rt->sample_kind = lectra_classify_format(&asbd);
                rt->big_endian = (asbd.mFormatFlags & kAudioFormatFlagIsBigEndian) != 0;
                if (rt->sample_kind == LECTRA_SAMPLE_UNSUPPORTED) {
                    lectra_tap_teardown(state);
                    char tmp[256];
                    snprintf(tmp, sizeof(tmp), "unsupported Core Audio tap format (format 0x%x, flags 0x%x, %u bits)",
                             (unsigned)asbd.mFormatID, (unsigned)asbd.mFormatFlags, (unsigned)asbd.mBitsPerChannel);
                    write_err(err_buf, err_cap, tmp);
                    return NULL;
                }
            }
            rt->cb = cb;
            rt->ctx = ctx;

            AudioDeviceIOProcID procID = NULL;
            st = AudioDeviceCreateIOProcID(aggID, lectra_tap_io_proc, rt, &procID);
            if (st != noErr || procID == NULL) {
                lectra_tap_teardown(state);
                char tmp[256];
                snprintf(tmp, sizeof(tmp), "cannot attach Core Audio tap IOProc (OSStatus %d)", (int)st);
                write_err(err_buf, err_cap, tmp);
                return NULL;
            }
            state.procID = procID;

            st = AudioDeviceStart(aggID, procID);
            if (st != noErr) {
                lectra_tap_teardown(state);
                char tmp[256];
                snprintf(tmp, sizeof(tmp), "cannot start Core Audio tap device (OSStatus %d)", (int)st);
                write_err(err_buf, err_cap, tmp);
                return NULL;
            }

            // Follow Zoom helper processes that appear later (best effort; failure is harmless).
            state.queue = dispatch_queue_create("app.lectra.zoom-tap", DISPATCH_QUEUE_SERIAL);
            __weak LectraTapState *weak = state;
            state.listener = ^(UInt32 inNumberAddresses, const AudioObjectPropertyAddress *inAddresses) {
                (void)inNumberAddresses;
                (void)inAddresses;
                LectraTapState *strong = weak;
                if (strong) {
                    lectra_tap_refresh_processes(strong);
                }
            };
            AudioObjectPropertyAddress listAddr = lectra_global_addr(kAudioHardwarePropertyProcessObjectList);
            if (AudioObjectAddPropertyListenerBlock(kAudioObjectSystemObject, &listAddr, state.queue, state.listener) != noErr) {
                state.listener = nil;
            }

            if (out_sample_rate) *out_sample_rate = rt->sample_rate;
            if (out_channels) *out_channels = rt->channels;
            return (__bridge_retained void *)state;
        }
        write_err(err_buf, err_cap, "Zoom 音声の取り込みには macOS 14.2 以降が必要です / Core Audio Process Tap requires macOS 14.2+");
        return NULL;
    }
}

/// Stop and release a handle from `lectra_macos_tap_start`. After this returns the callback is
/// never invoked again, so the caller may free `ctx`.
void lectra_macos_tap_stop(void *handle) {
    if (!handle) {
        return;
    }
    @autoreleasepool {
        LectraTapState *state = (__bridge_transfer LectraTapState *)handle;
        if (@available(macOS 14.2, *)) {
            lectra_tap_teardown(state);
        }
        state = nil; // dealloc frees the realtime block
    }
}
