// AppKit and capture lifecycle operations are confined to the main queue.
#import <AppKit/AppKit.h>
#import <CoreVideo/CoreVideo.h>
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

static uint64_t hashPixelBuffer(CVImageBufferRef imageBuffer) {
    if (!imageBuffer) return 0;
    if (CVPixelBufferLockBaseAddress(imageBuffer, kCVPixelBufferLock_ReadOnly) != kCVReturnSuccess) {
        return 0;
    }
    uint64_t hash = 14695981039346656037ULL;
    size_t planeCount = CVPixelBufferGetPlaneCount(imageBuffer);
    if (planeCount == 0) {
        const uint8_t *base = (const uint8_t *)CVPixelBufferGetBaseAddress(imageBuffer);
        size_t height = CVPixelBufferGetHeight(imageBuffer);
        size_t width = CVPixelBufferGetWidth(imageBuffer);
        size_t bpr = CVPixelBufferGetBytesPerRow(imageBuffer);
        size_t rowBytes = width * 4;
        if (rowBytes > bpr) rowBytes = bpr;
        if (base) {
            for (size_t y = 0; y < height; y++) {
                const uint8_t *row = base + y * bpr;
                for (size_t x = 0; x < rowBytes; x++) {
                    hash ^= (uint64_t)row[x];
                    hash *= 1099511628211ULL;
                }
            }
        }
    } else {
        for (size_t p = 0; p < planeCount; p++) {
            const uint8_t *base = (const uint8_t *)CVPixelBufferGetBaseAddressOfPlane(imageBuffer, p);
            size_t height = CVPixelBufferGetHeightOfPlane(imageBuffer, p);
            size_t bpr = CVPixelBufferGetBytesPerRowOfPlane(imageBuffer, p);
            size_t width = CVPixelBufferGetWidthOfPlane(imageBuffer, p);
            size_t rowBytes = width < bpr ? width : bpr;
            if (base) {
                for (size_t y = 0; y < height; y++) {
                    const uint8_t *row = base + y * bpr;
                    for (size_t x = 0; x < rowBytes; x++) {
                        hash ^= (uint64_t)row[x];
                        hash *= 1099511628211ULL;
                    }
                }
            }
        }
    }
    CVPixelBufferUnlockBaseAddress(imageBuffer, kCVPixelBufferLock_ReadOnly);
    return hash;
}

// Each stream gets its own output. A late callback from a stopped stream
// cannot put old frames into its replacement's history.
@interface NSStatsFrameOutput : NSObject <SCStreamOutput> {
    os_unfair_lock _lock;
    double _times[FrameHistoryCapacity];
    NSUInteger _first;
    NSUInteger _count;
    double _lastArrivalTime;
    CMTime _lastPTS;
    uint64_t _lastPixelHash;
    bool _hasPixelHash;
}
- (int)fpsAtTime:(double)now;
@end

@implementation NSStatsFrameOutput
- (instancetype)init {
    self = [super init];
    if (self) {
        _lock = OS_UNFAIR_LOCK_INIT;
        _lastPTS = kCMTimeInvalid;
    }
    return self;
}

- (void)stream:(SCStream *__unused)stream didOutputSampleBuffer:(CMSampleBufferRef)sample
        ofType:(SCStreamOutputType __unused)type {
    if (!CMSampleBufferIsValid(sample)) return;
    NSArray *attachments = (__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(sample, false);
    NSDictionary *frame = attachments.firstObject;
    NSNumber *status = frame[SCStreamFrameInfoStatus];
    if (!status) return;
    SCFrameStatus frameStatus = (SCFrameStatus)status.integerValue;
    if (frameStatus == SCFrameStatusStopped) {
        os_unfair_lock_lock(&_lock);
        _first = 0;
        _count = 0;
        _lastArrivalTime = 0;
        _lastPTS = kCMTimeInvalid;
        _hasPixelHash = false;
        os_unfair_lock_unlock(&_lock);
        return;
    }
    // Count only completed frames; do not wipe history on Idle/Started/Blank/Suspended.
    if (frameStatus != SCFrameStatusComplete) return;
    // Skip compositor pacing frames that reported zero dirty rectangles.
    NSArray *dirtyRects = frame[SCStreamFrameInfoDirtyRects];
    if (dirtyRects != nil && dirtyRects.count == 0) return;
    CMTime pts = CMSampleBufferGetPresentationTimeStamp(sample);
    NSNumber *displayTime = frame[SCStreamFrameInfoDisplayTime];
    if (!displayTime) return;
    double time = CMTimeGetSeconds(CMClockMakeHostTimeFromSystemUnits(displayTime.unsignedLongLongValue));
    if (!isfinite(time)) return;
    CVImageBufferRef imageBuffer = CMSampleBufferGetImageBuffer(sample);
    uint64_t pixelHash = imageBuffer ? hashPixelBuffer(imageBuffer) : 0;
    double arrivalTime = CACurrentMediaTime();

    os_unfair_lock_lock(&_lock);
    if (CMTIME_IS_VALID(pts) && CMTIME_IS_VALID(_lastPTS) && CMTimeCompare(pts, _lastPTS) == 0) {
        os_unfair_lock_unlock(&_lock);
        return;
    }
    if (imageBuffer && _hasPixelHash && pixelHash == _lastPixelHash) {
        // Byte-identical 16x16 frame: compositor re-emit, not a new rendered frame.
        _lastPTS = pts;
        os_unfair_lock_unlock(&_lock);
        return;
    }
    if (imageBuffer) {
        _lastPixelHash = pixelHash;
        _hasPixelHash = true;
    }
    if (CMTIME_IS_VALID(pts)) {
        _lastPTS = pts;
    }
    NSUInteger next = (_first + _count) % FrameHistoryCapacity;
    NSUInteger previous = (next + FrameHistoryCapacity - 1) % FrameHistoryCapacity;
    if (!_count || time > _times[previous]) {
        _times[next] = time;
        if (_count == FrameHistoryCapacity) {
            _first = (_first + 1) % FrameHistoryCapacity;
        } else {
            _count++;
        }
        _lastArrivalTime = arrivalTime;
    }
    os_unfair_lock_unlock(&_lock);
}

- (int)fpsAtTime:(double)now {
    os_unfair_lock_lock(&_lock);
    int fps = -1;
    if (_count && now - _lastArrivalTime <= 1.2) {
        NSUInteger last = (_first + _count - 1) % FrameHistoryCapacity;
        double newestDisplayTime = _times[last];
        while (_count && _times[_first] < newestDisplayTime - 1.0) {
            _first = (_first + 1) % FrameHistoryCapacity;
            _count--;
        }
        if (_count >= 2) {
            double oldestDisplayTime = _times[_first];
            double span = newestDisplayTime - oldestDisplayTime;
            if (span >= 0.15) {
                fps = (int)lround((double)(_count - 1) / span);
            }
        }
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
            config.queueDepth = 4;
            config.showsCursor = NO;
            config.minimumFrameInterval = kCMTimeZero;
            SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:config delegate:self];
            if (!self.sampleQueue) {
                self.sampleQueue = dispatch_queue_create("hu.nodestats.overlay.frame-samples",
                    dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INITIATED, 0));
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
        static bool windowDirty;
        static CGDirectDisplayID windowDisplay;
        static dispatch_once_t observerOnce;
        dispatch_once(&observerOnce, ^{
            windowDirty = true;
            NSNotificationCenter *workspace = NSWorkspace.sharedWorkspace.notificationCenter;
            for (NSNotificationName name in @[NSWorkspaceDidActivateApplicationNotification,
                    NSWorkspaceActiveSpaceDidChangeNotification]) {
                [workspace addObserverForName:name object:nil queue:NSOperationQueue.mainQueue
                    usingBlock:^(NSNotification *__unused note) {
                        windowDirty = true;
                    }];
            }
        });
        *display = 0;
        *foregroundPID = 0;
        if (screensAsleep || (!measure && !application[0])) {
            [counter track:0];
            nextWindowCheck = 0;
            windowDirty = true;
            return screensAsleep ? -2 : -1;
        }
        if (!counter) counter = [NSStatsFrameCounter new];
        NSRunningApplication *app = NSWorkspace.sharedWorkspace.frontmostApplication;
        bool visible = !application[0] || [appKey(app) isEqualToString:@(application)];
        if (!visible) {
            [counter track:0];
            nextWindowCheck = 0;
            windowDirty = true;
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
        bool slowFallbackDue = !window && now >= nextWindowCheck;
        if (refreshWindow || windowDirty || slowFallbackDue || *foregroundPID != lastPID || capture != wasCapturing) {
            nextWindowCheck = now + 3.0;
            windowDirty = false;
            lastPID = *foregroundPID;
            wasCapturing = capture;
            window = 0;
            windowDisplay = 0;
            captureAllowed = capture && CGPreflightScreenCaptureAccess();
            NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(
                    kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
            // Prefer the largest visible layer-0 window owned by the foreground process.
            // Fallback to other visible layers if none exist at layer 0 (e.g. fullscreen CrossOver).
            CGRect layer0Bounds = CGRectNull;
            double layer0Area = 0;
            CGWindowID layer0Window = 0;
            CGRect fallbackBounds = CGRectNull;
            double fallbackArea = 0;
            CGWindowID fallbackWindow = 0;
            for (NSDictionary *info in windows) {
                if ([info[(id)kCGWindowOwnerPID] intValue] != lastPID) continue;
                NSNumber *alphaNum = info[(id)kCGWindowAlpha];
                if (alphaNum && alphaNum.doubleValue <= 0.01) continue;
                CGRect bounds;
                if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)info[(id)kCGWindowBounds], &bounds)) continue;
                double w = CGRectGetWidth(bounds);
                double h = CGRectGetHeight(bounds);
                if (w < 64.0 || h < 64.0) continue;
                double area = w * h;
                int layer = [info[(id)kCGWindowLayer] intValue];
                if (layer == 0) {
                    if (area > layer0Area) {
                        layer0Area = area;
                        layer0Bounds = bounds;
                        layer0Window = [info[(id)kCGWindowNumber] unsignedIntValue];
                    }
                } else if (layer >= 0 && area > fallbackArea) {
                    fallbackArea = area;
                    fallbackBounds = bounds;
                    fallbackWindow = [info[(id)kCGWindowNumber] unsignedIntValue];
                }
            }
            CGRect selectedBounds = CGRectNull;
            if (layer0Window) {
                window = layer0Window;
                selectedBounds = layer0Bounds;
            } else if (fallbackWindow) {
                window = fallbackWindow;
                selectedBounds = fallbackBounds;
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
