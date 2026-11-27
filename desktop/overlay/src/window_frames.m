// All capture lifecycle and sample callbacks run on the AppKit main queue.
#import <AppKit/AppKit.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <QuartzCore/QuartzCore.h>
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

@interface NSStatsFrameCounter : NSObject <SCStreamOutput, SCStreamDelegate>
@property SCStream *stream;
@property CGWindowID window;
@property NSUInteger generation;
@property double started;
@property BOOL receivingFrames;
@property double retryAfter;
@property NSMutableArray<NSNumber *> *times;
@end

@implementation NSStatsFrameCounter
- (void)reset {
    self.generation++;
    [self.stream stopCaptureWithCompletionHandler:^(NSError *__unused error) {}];
    self.stream = nil;
    self.started = 0;
    self.receivingFrames = NO;
    self.window = 0;
    self.times = [NSMutableArray array];
}
- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (self.stream == stream) { [self reset]; self.retryAfter = CACurrentMediaTime() + 2; }
    });
}
- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sample ofType:(SCStreamOutputType)type {
    if (stream != self.stream || !CMSampleBufferIsValid(sample)) return;
    NSArray *attachments = (__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(sample, false);
    NSNumber *status = attachments.firstObject[SCStreamFrameInfoStatus];
    if (!status) return;
    if (status.integerValue == SCFrameStatusIdle) return;
    if (status.integerValue != SCFrameStatusComplete && status.integerValue != SCFrameStatusStarted) {
        self.receivingFrames = NO;
        [self.times removeAllObjects];
        return;
    }
    NSNumber *displayTime = attachments.firstObject[SCStreamFrameInfoDisplayTime];
    if (!displayTime) return;
    double time = CMTimeGetSeconds(CMClockMakeHostTimeFromSystemUnits(displayTime.unsignedLongLongValue));
    if (!self.receivingFrames) self.started = CACurrentMediaTime();
    self.receivingFrames = YES;
    if (isfinite(time) && (!self.times.count || time > self.times.lastObject.doubleValue))
        [self.times addObject:@(time)];
}
- (int)fpsAtTime:(double)now {
    if (!self.receivingFrames || !self.started || now - self.started < 1) return -1;
    while (self.times.count && self.times.firstObject.doubleValue <= now - 1)
        [self.times removeObjectAtIndex:0];
    return (int)self.times.count;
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
            NSError *outputError = nil;
            if (![stream addStreamOutput:self type:SCStreamOutputTypeScreen
                      sampleHandlerQueue:dispatch_get_main_queue() error:&outputError]) {
                [self reset]; self.retryAfter = CACurrentMediaTime() + 2; return;
            }
            self.stream = stream;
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
int ns_window_fps(const char *application, bool measure, uint32_t *display) {
    @autoreleasepool {
        static NSStatsFrameCounter *counter;
        static double nextWindowCheck;
        static pid_t lastPID;
        static CGWindowID window;
        static bool captureAllowed;
        static CGDirectDisplayID windowDisplay;
        *display = 0;
        if (!counter) counter = [NSStatsFrameCounter new];
        NSRunningApplication *app = NSWorkspace.sharedWorkspace.frontmostApplication;
        bool visible = !application[0] || [appKey(app) isEqualToString:@(application)];
        if (!visible || (!measure && !application[0])) {
            [counter track:0];
            nextWindowCheck = 0;
            return visible ? -1 : -2;
        }
        double now = CACurrentMediaTime();
        if (now >= nextWindowCheck || app.processIdentifier != lastPID) {
            nextWindowCheck = now + 0.25;
            lastPID = app.processIdentifier;
            window = 0;
            windowDisplay = 0;
            captureAllowed = measure && CGPreflightScreenCaptureAccess();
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
        [counter track:measure && captureAllowed ? window : 0];
        return [counter fpsAtTime:now];
    }
}
