// AppKit and capture lifecycle operations are confined to the main queue.
#import <AppKit/AppKit.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <QuartzCore/QuartzCore.h>
#import <os/lock.h>
#import <os/log.h>

static NSString *appKey(NSRunningApplication *app) {
    return app.bundleURL.path ?: app.executableURL.path;
}

bool ns_screen_access(bool request) {
    return request ? CGRequestScreenCaptureAccess() : CGPreflightScreenCaptureAccess();
}

void ns_list_apps(void) {
    @autoreleasepool {
        NSMutableDictionary *apps = [NSMutableDictionary dictionary];
        for (NSRunningApplication *app in NSWorkspace.sharedWorkspace.runningApplications) {
            NSString *key = appKey(app);
            if (app.activationPolicy == NSApplicationActivationPolicyRegular && key && app.localizedName)
                apps[key] = app.localizedName;
        }
        NSData *json = [NSJSONSerialization dataWithJSONObject:apps options:0 error:nil];
        if (json) fwrite(json.bytes, 1, json.length, stdout);
    }
}

typedef void (*NSStatsContextChanged)(const void *context);

// Written by notifications and read by the HUD on the AppKit main queue.
static bool screensAsleep;

@interface NSStatsObservers : NSObject
@property NSStatsContextChanged callback;
@property const void *context;
@property NSMutableArray<id> *workspaceTokens;
@property id screenToken;
@end

@implementation NSStatsObservers
@end

void *ns_overlay_observe(NSStatsContextChanged callback, const void *context) {
    NSStatsObservers *observers = [NSStatsObservers new];
    observers.callback = callback;
    observers.context = context;
    observers.workspaceTokens = [NSMutableArray array];
    __weak NSStatsObservers *weakObservers = observers;
    void (^changed)(NSNotification *) = ^(NSNotification *note) {
        NSStatsObservers *active = weakObservers;
        if (!active.callback) return;
        if ([note.name isEqualToString:NSWorkspaceScreensDidSleepNotification]) {
            screensAsleep = true;
        } else if ([note.name isEqualToString:NSWorkspaceScreensDidWakeNotification] ||
                   [note.name isEqualToString:NSWorkspaceDidWakeNotification]) {
            screensAsleep = false;
        }
        active.callback(active.context);
    };
    NSNotificationCenter *workspace = NSWorkspace.sharedWorkspace.notificationCenter;
    for (NSNotificationName name in @[NSWorkspaceDidActivateApplicationNotification,
            NSWorkspaceActiveSpaceDidChangeNotification, NSWorkspaceDidWakeNotification,
            NSWorkspaceScreensDidSleepNotification, NSWorkspaceScreensDidWakeNotification]) {
        id token = [workspace addObserverForName:name object:nil queue:NSOperationQueue.mainQueue usingBlock:changed];
        [observers.workspaceTokens addObject:token];
    }
    observers.screenToken = [NSNotificationCenter.defaultCenter
        addObserverForName:NSApplicationDidChangeScreenParametersNotification
        object:nil queue:NSOperationQueue.mainQueue usingBlock:changed];
    return (__bridge_retained void *)observers;
}

void ns_overlay_unobserve(void *token) {
    NSStatsObservers *observers = (__bridge_transfer NSStatsObservers *)token;
    observers.callback = NULL;
    for (id observer in observers.workspaceTokens) {
        [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:observer];
    }
    [NSNotificationCenter.defaultCenter removeObserver:observers.screenToken];
}

enum { FrameHistoryCapacity = 1024 };

// Each stream gets its own output. A late callback from a stopped stream
// cannot put old frames into its replacement's history.
@interface NSStatsFrameOutput : NSObject <SCStreamOutput> {
    os_unfair_lock _lock;
    double _times[FrameHistoryCapacity];
    NSUInteger _first;
    NSUInteger _count;
    double _started;
}
- (int)fpsAtTime:(double)now;
@end

@implementation NSStatsFrameOutput
- (instancetype)init {
    self = [super init];
    if (self) _lock = OS_UNFAIR_LOCK_INIT;
    return self;
}

- (void)stream:(SCStream *__unused)stream didOutputSampleBuffer:(CMSampleBufferRef)sample
        ofType:(SCStreamOutputType __unused)type {
    if (!CMSampleBufferIsValid(sample)) return;
    NSArray *attachments = (__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(sample, false);
    NSDictionary *frame = attachments.firstObject;
    NSNumber *status = frame[SCStreamFrameInfoStatus];
    if (!status || status.integerValue == SCFrameStatusIdle) return;
    if (status.integerValue != SCFrameStatusComplete && status.integerValue != SCFrameStatusStarted) {
        os_unfair_lock_lock(&_lock);
        _first = 0;
        _count = 0;
        _started = 0;
        os_unfair_lock_unlock(&_lock);
        return;
    }
    NSNumber *displayTime = frame[SCStreamFrameInfoDisplayTime];
    if (!displayTime) return;
    double time = CMTimeGetSeconds(CMClockMakeHostTimeFromSystemUnits(displayTime.unsignedLongLongValue));
    if (!isfinite(time)) return;

    os_unfair_lock_lock(&_lock);
    NSUInteger next = (_first + _count) % FrameHistoryCapacity;
    NSUInteger previous = (next + FrameHistoryCapacity - 1) % FrameHistoryCapacity;
    if (!_count || time > _times[previous]) {
        if (!_started) _started = CACurrentMediaTime();
        _times[next] = time;
        if (_count == FrameHistoryCapacity) {
            _first = (_first + 1) % FrameHistoryCapacity;
        } else {
            _count++;
        }
    }
    os_unfair_lock_unlock(&_lock);
}

- (int)fpsAtTime:(double)now {
    os_unfair_lock_lock(&_lock);
    int fps = -1;
    if (_started && now - _started >= 1) {
        while (_count && _times[_first] <= now - 1) {
            _first = (_first + 1) % FrameHistoryCapacity;
            _count--;
        }
        fps = (int)_count;
    }
    os_unfair_lock_unlock(&_lock);
    return fps;
}
@end

@interface NSStatsFrameCounter : NSObject <SCStreamDelegate>
@property SCStream *stream;
@property NSStatsFrameOutput *output;
@property dispatch_queue_t sampleQueue;
@property CGWindowID window;
@property NSUInteger generation;
@property double retryAfter;
@property double nextFPSRead;
@property int latestFPS;
@end

@implementation NSStatsFrameCounter
- (void)reset {
    self.generation++;
    [self.stream stopCaptureWithCompletionHandler:^(NSError *__unused error) {}];
    self.stream = nil;
    self.output = nil;
    self.window = 0;
    self.nextFPSRead = 0;
    self.latestFPS = -1;
}
- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (self.stream == stream) { [self reset]; self.retryAfter = CACurrentMediaTime() + 2; }
    });
}
- (int)fpsAtTime:(double)now {
    if (!self.output) return -1;
    if (now >= self.nextFPSRead) {
        // Publish every other 100 ms HUD maintenance tick.
        self.nextFPSRead = now + 0.19;
        self.latestFPS = [self.output fpsAtTime:now];
    }
    return self.latestFPS;
}
- (void)track:(CGWindowID)wid {
    if (wid == self.window) return;
    [self reset];
    if (!wid || CACurrentMediaTime() < self.retryAfter) return;
    self.window = wid;
    NSUInteger generation = self.generation;
    [SCShareableContent getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:YES
        completionHandler:^(SCShareableContent *content, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (self.generation != generation) return;
            SCWindow *chosen = nil;
            for (SCWindow *w in content.windows) if (w.windowID == wid) { chosen = w; break; }
            if (!chosen) {
                os_log_error(OS_LOG_DEFAULT, "FPS window %u unavailable (ScreenCaptureKit error %ld)", wid, (long)error.code);
                [self reset];
                self.retryAfter = CACurrentMediaTime() + 2;
                return;
            }
            SCContentFilter *filter = [[SCContentFilter alloc] initWithDesktopIndependentWindow:chosen];
            SCStreamConfiguration *config = [SCStreamConfiguration new];
            config.width = 16;
            config.height = 16;
            config.showsCursor = NO;
            config.minimumFrameInterval = kCMTimeZero;
            SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:config delegate:self];
            if (!self.sampleQueue) {
                self.sampleQueue = dispatch_queue_create("hu.nodestats.overlay.frame-samples",
                    dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_UTILITY, 0));
            }
            NSStatsFrameOutput *output = [NSStatsFrameOutput new];
            NSError *outputError = nil;
            if (![stream addStreamOutput:output type:SCStreamOutputTypeScreen
                      sampleHandlerQueue:self.sampleQueue error:&outputError]) {
                [self reset]; self.retryAfter = CACurrentMediaTime() + 2; return;
            }
            self.stream = stream;
            self.output = output;
            [stream startCaptureWithCompletionHandler:^(NSError *failure) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    if (self.generation != generation) return;
                    if (failure) {
                        os_log_error(OS_LOG_DEFAULT, "FPS stream failed to start (ScreenCaptureKit error %ld)", (long)failure.code);
                        [self reset];
                        self.retryAfter = CACurrentMediaTime() + 2;
                    }
                });
            }];
        });
    }];
}
@end

// -2 hides the HUD, -1 denotes an unavailable frame rate.
int ns_window_fps(const char *application, bool measure, bool refreshWindow, pid_t preferredPID,
        uint32_t *display, pid_t *foregroundPID) {
    @autoreleasepool {
        static NSStatsFrameCounter *counter;
        static double nextWindowCheck;
        static pid_t lastPID;
        static CGWindowID window;
        static bool captureAllowed;
        static bool wasCapturing;
        static CGDirectDisplayID windowDisplay;
        *display = 0;
        *foregroundPID = 0;
        if (screensAsleep || (!measure && !application[0])) {
            [counter track:0];
            nextWindowCheck = 0;
            return screensAsleep ? -2 : -1;
        }
        if (!counter) counter = [NSStatsFrameCounter new];
        NSRunningApplication *app = NSWorkspace.sharedWorkspace.frontmostApplication;
        bool visible = !application[0] || [appKey(app) isEqualToString:@(application)];
        if (!visible) {
            [counter track:0];
            nextWindowCheck = 0;
            return -2;
        }
        *foregroundPID = app.processIdentifier;
        bool capture = measure && (!preferredPID || preferredPID != *foregroundPID);
        if (!capture && !application[0]) {
            [counter track:0];
            nextWindowCheck = 0;
            return -1;
        }
        double now = CACurrentMediaTime();
        if (refreshWindow || now >= nextWindowCheck || *foregroundPID != lastPID || capture != wasCapturing) {
            nextWindowCheck = now + 0.75;
            lastPID = *foregroundPID;
            wasCapturing = capture;
            window = 0;
            windowDisplay = 0;
            captureAllowed = capture && CGPreflightScreenCaptureAccess();
            NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(
                    kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
            // Fullscreen CrossOver windows can be above the normal window layer.
            // Prefer the largest visible surface owned by the foreground process.
            CGRect selectedBounds = CGRectNull;
            double selectedArea = 0;
            for (NSDictionary *info in windows) {
                if ([info[(id)kCGWindowOwnerPID] intValue] != lastPID) continue;
                CGRect bounds;
                if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)info[(id)kCGWindowBounds], &bounds)) continue;
                double area = CGRectGetWidth(bounds) * CGRectGetHeight(bounds);
                if (area <= selectedArea) continue;
                selectedArea = area;
                selectedBounds = bounds;
                window = [info[(id)kCGWindowNumber] unsignedIntValue];
            }
            if (window) {
                uint32_t count = 0;
                CGGetDisplaysWithPoint(CGPointMake(CGRectGetMidX(selectedBounds), CGRectGetMidY(selectedBounds)),
                                       1, &windowDisplay, &count);
                if (!count) windowDisplay = 0;
            }
        }
        *display = application[0] ? windowDisplay : 0;
        [counter track:capture && captureAllowed ? window : 0];
        return [counter fpsAtTime:now];
    }
}
