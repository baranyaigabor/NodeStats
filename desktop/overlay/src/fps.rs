//! Cross-platform zero-config display scanout / refresh-rate measurement (`--probe-fps`).
//!
//! NOTE: This module probes the display's scanout/refresh rate (Hz), NOT an
//! individual application's rendered FPS.
//!
//! - macOS: Apple Silicon Display Coprocessor (`IOReport` `DCP*/scanout`) with
//!   automatic `CVDisplayLink` fallback on Intel Macs or non-DCP displays.
//! - Windows: Desktop Window Manager (`DwmGetCompositionTimingInfo`) with
//!   `EnumDisplaySettingsW` refresh-rate fallback.
//! - Linux: DRM hardware CRTC scanout sequence (`/dev/dri/card*`) with
//!   runtime-`dlopen` X11 `XDamage` + `XRandR` fallback (zero compile-time X11/DRM linking).

#[cfg(target_os = "macos")]
mod imp {
    use std::ffi::{c_char, c_void, CStr};
    use std::ptr;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;
    use std::time::Instant;

    type CFTypeRef = *const c_void;
    type CFAllocatorRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFDictionaryRef = *const c_void;
    type CFMutableDictionaryRef = *mut c_void;
    type CFArrayRef = *const c_void;
    type CFIndex = isize;
    type CFStringEncoding = u32;

    const K_CF_STRING_ENCODING_UTF8: CFStringEncoding = 0x0800_0100;
    const MIN_SAMPLE_DT_SECS: f64 = 0.15;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithCString(
            alloc: CFAllocatorRef,
            c_str: *const c_char,
            encoding: CFStringEncoding,
        ) -> CFStringRef;
        fn CFDictionaryCreateMutableCopy(
            alloc: CFAllocatorRef,
            capacity: CFIndex,
            the_dict: CFDictionaryRef,
        ) -> CFMutableDictionaryRef;
        fn CFDictionaryGetValue(the_dict: CFDictionaryRef, key: *const c_void) -> *const c_void;
        fn CFArrayGetCount(the_array: CFArrayRef) -> CFIndex;
        fn CFArrayGetValueAtIndex(the_array: CFArrayRef, idx: CFIndex) -> *const c_void;
        fn CFRelease(cf: CFTypeRef);
    }

    #[link(name = "CoreVideo", kind = "framework")]
    extern "C" {
        fn CVDisplayLinkCreateWithActiveCGDisplays(display_link_out: *mut *mut c_void) -> i32;
        fn CVDisplayLinkSetOutputCallback(
            display_link: *mut c_void,
            callback: unsafe extern "C" fn(
                *mut c_void,
                *const c_void,
                *const c_void,
                u64,
                *mut u64,
                *mut c_void,
            ) -> i32,
            user_info: *mut c_void,
        ) -> i32;
        fn CVDisplayLinkStart(display_link: *mut c_void) -> i32;
        fn CVDisplayLinkStop(display_link: *mut c_void) -> i32;
        fn CVDisplayLinkRelease(display_link: *mut c_void);
    }

    type FnCopyChannelsInGroup =
        unsafe extern "C" fn(CFStringRef, CFStringRef, u64, u64, u64) -> CFDictionaryRef;
    type FnCreateSubscription = unsafe extern "C" fn(
        CFTypeRef,
        CFMutableDictionaryRef,
        *mut CFMutableDictionaryRef,
        u64,
        CFTypeRef,
    ) -> CFTypeRef;
    type FnCreateSamples =
        unsafe extern "C" fn(CFTypeRef, CFMutableDictionaryRef, CFTypeRef) -> CFDictionaryRef;
    type FnCreateSamplesDelta =
        unsafe extern "C" fn(CFDictionaryRef, CFDictionaryRef, CFTypeRef) -> CFDictionaryRef;
    type FnSimpleGetIntegerValue = unsafe extern "C" fn(CFDictionaryRef, i32) -> i64;

    struct IoReportApi {
        dl_handle: *mut c_void,
        copy_channels_in_group: FnCopyChannelsInGroup,
        create_subscription: FnCreateSubscription,
        create_samples: FnCreateSamples,
        create_samples_delta: FnCreateSamplesDelta,
        simple_get_int: FnSimpleGetIntegerValue,
    }

    impl IoReportApi {
        unsafe fn load() -> Option<Self> {
            let dl_handle = libc::dlopen(c"/usr/lib/libIOReport.dylib".as_ptr(), libc::RTLD_LAZY);
            if dl_handle.is_null() {
                return None;
            }
            let sym = |name: &CStr| -> *mut c_void { libc::dlsym(dl_handle, name.as_ptr()) };
            let p_copy = sym(c"IOReportCopyChannelsInGroup");
            let p_sub = sym(c"IOReportCreateSubscription");
            let p_samp = sym(c"IOReportCreateSamples");
            let p_delta = sym(c"IOReportCreateSamplesDelta");
            let p_int = sym(c"IOReportSimpleGetIntegerValue");
            if p_copy.is_null()
                || p_sub.is_null()
                || p_samp.is_null()
                || p_delta.is_null()
                || p_int.is_null()
            {
                libc::dlclose(dl_handle);
                return None;
            }
            Some(Self {
                dl_handle,
                copy_channels_in_group: std::mem::transmute::<*mut c_void, FnCopyChannelsInGroup>(
                    p_copy,
                ),
                create_subscription: std::mem::transmute::<*mut c_void, FnCreateSubscription>(
                    p_sub,
                ),
                create_samples: std::mem::transmute::<*mut c_void, FnCreateSamples>(p_samp),
                create_samples_delta: std::mem::transmute::<*mut c_void, FnCreateSamplesDelta>(
                    p_delta,
                ),
                simple_get_int: std::mem::transmute::<*mut c_void, FnSimpleGetIntegerValue>(p_int),
            })
        }
    }

    impl Drop for IoReportApi {
        fn drop(&mut self) {
            if !self.dl_handle.is_null() {
                unsafe {
                    libc::dlclose(self.dl_handle);
                }
            }
        }
    }

    struct DcpSub {
        sub: CFTypeRef,
        sub_ch: CFMutableDictionaryRef,
        prev_sample: CFDictionaryRef,
    }

    impl Drop for DcpSub {
        fn drop(&mut self) {
            unsafe {
                if !self.prev_sample.is_null() {
                    CFRelease(self.prev_sample);
                }
                if !self.sub_ch.is_null() {
                    CFRelease(self.sub_ch.cast());
                }
                if !self.sub.is_null() {
                    CFRelease(self.sub);
                }
            }
        }
    }

    struct CvDisplayLinkFallback {
        link: *mut c_void,
        ticks: Arc<AtomicU64>,
        prev_ticks: u64,
        prev_at: Instant,
    }

    unsafe extern "C" fn display_link_cb(
        _display_link: *mut c_void,
        _in_now: *const c_void,
        _in_output_time: *const c_void,
        _flags_in: u64,
        _flags_out: *mut u64,
        user_info: *mut c_void,
    ) -> i32 {
        if !user_info.is_null() {
            let counter = unsafe { &*(user_info as *const AtomicU64) };
            counter.fetch_add(1, Ordering::Relaxed);
        }
        0
    }

    impl CvDisplayLinkFallback {
        fn new() -> Option<Self> {
            let mut link: *mut c_void = ptr::null_mut();
            let ticks = Arc::new(AtomicU64::new(0));
            unsafe {
                if CVDisplayLinkCreateWithActiveCGDisplays(&raw mut link) != 0 || link.is_null() {
                    return None;
                }
                let user_info = Arc::as_ptr(&ticks) as *mut c_void;
                if CVDisplayLinkSetOutputCallback(link, display_link_cb, user_info) != 0
                    || CVDisplayLinkStart(link) != 0
                {
                    CVDisplayLinkRelease(link);
                    return None;
                }
            }
            Some(Self {
                link,
                ticks,
                prev_ticks: 0,
                prev_at: Instant::now(),
            })
        }

        fn sample(&mut self, now: Instant) -> Option<u32> {
            let dt = now.duration_since(self.prev_at).as_secs_f64();
            if dt < MIN_SAMPLE_DT_SECS {
                return None;
            }
            let cur = self.ticks.load(Ordering::Relaxed);
            let delta = cur.wrapping_sub(self.prev_ticks);
            self.prev_ticks = cur;
            self.prev_at = now;
            if delta == 0 {
                return None;
            }
            let fps = ((delta as f64) / dt).round() as u32;
            Some(fps.clamp(1, 500))
        }
    }

    impl Drop for CvDisplayLinkFallback {
        fn drop(&mut self) {
            if !self.link.is_null() {
                unsafe {
                    CVDisplayLinkStop(self.link);
                    CVDisplayLinkRelease(self.link);
                }
            }
        }
    }

    unsafe fn cf_str(s: &CStr) -> CFStringRef {
        CFStringCreateWithCString(ptr::null(), s.as_ptr(), K_CF_STRING_ENCODING_UTF8)
    }

    pub(super) struct PlatformSampler {
        // Declared before `api` so CF objects are released before `dlclose`.
        subs: Vec<DcpSub>,
        ior_channels_key: CFStringRef,
        api: Option<IoReportApi>,
        last_at: Instant,
        dcp_seen_nonzero: bool,
        cv: Option<CvDisplayLinkFallback>,
    }

    impl PlatformSampler {
        pub(super) fn new() -> Self {
            const GROUPS: [&CStr; 5] = [c"DCP", c"DCPEXT0", c"DCPEXT1", c"DCPEXT2", c"DCPEXT3"];
            let api = unsafe { IoReportApi::load() };
            let mut subs = Vec::new();
            let mut ior_channels_key: CFStringRef = ptr::null();

            if let Some(ref api) = api {
                unsafe {
                    ior_channels_key = cf_str(c"IOReportChannels");
                    let subgroup = cf_str(c"scanout");
                    if !ior_channels_key.is_null() && !subgroup.is_null() {
                        for group_name in GROUPS {
                            let group = cf_str(group_name);
                            if group.is_null() {
                                continue;
                            }
                            let ch = (api.copy_channels_in_group)(group, subgroup, 0, 0, 0);
                            CFRelease(group);
                            if ch.is_null() {
                                continue;
                            }
                            let mch = CFDictionaryCreateMutableCopy(ptr::null(), 0, ch);
                            CFRelease(ch);
                            if mch.is_null() {
                                continue;
                            }
                            let mut sub_ch: CFMutableDictionaryRef = ptr::null_mut();
                            let sub = (api.create_subscription)(
                                ptr::null(),
                                mch,
                                &raw mut sub_ch,
                                0,
                                ptr::null(),
                            );
                            CFRelease(mch.cast());
                            if sub.is_null() || sub_ch.is_null() {
                                if !sub_ch.is_null() {
                                    CFRelease(sub_ch.cast());
                                }
                                if !sub.is_null() {
                                    CFRelease(sub);
                                }
                                continue;
                            }
                            let prev_sample = (api.create_samples)(sub, sub_ch, ptr::null());
                            subs.push(DcpSub {
                                sub,
                                sub_ch,
                                prev_sample,
                            });
                        }
                    }
                    if !subgroup.is_null() {
                        CFRelease(subgroup);
                    }
                }
            }

            let cv = if subs.is_empty() {
                CvDisplayLinkFallback::new()
            } else {
                None
            };

            Self {
                subs,
                ior_channels_key,
                api,
                last_at: Instant::now(),
                dcp_seen_nonzero: false,
                cv,
            }
        }

        pub(super) fn sample(&mut self) -> Option<u32> {
            let now = Instant::now();
            let dt = now.duration_since(self.last_at).as_secs_f64();
            if dt < MIN_SAMPLE_DT_SECS {
                return None;
            }

            if !self.subs.is_empty() {
                if let Some(ref api) = self.api {
                    let mut max_fps: u32 = 0;
                    for sub in &mut self.subs {
                        unsafe {
                            let cur = (api.create_samples)(sub.sub, sub.sub_ch, ptr::null());
                            if cur.is_null() {
                                continue;
                            }
                            if !sub.prev_sample.is_null() {
                                let delta =
                                    (api.create_samples_delta)(sub.prev_sample, cur, ptr::null());
                                if !delta.is_null() {
                                    let arr = CFDictionaryGetValue(delta, self.ior_channels_key)
                                        as CFArrayRef;
                                    if !arr.is_null() {
                                        let count = CFArrayGetCount(arr);
                                        let mut sum: i64 = 0;
                                        for i in 0..count {
                                            let item = CFArrayGetValueAtIndex(arr, i);
                                            if !item.is_null() {
                                                let val = (api.simple_get_int)(item, 0);
                                                if val > 0 {
                                                    sum = sum.saturating_add(val);
                                                }
                                            }
                                        }
                                        if sum > 0 {
                                            let fps = ((sum as f64) / dt).round() as u32;
                                            max_fps = max_fps.max(fps);
                                        }
                                    }
                                    CFRelease(delta);
                                }
                                CFRelease(sub.prev_sample);
                            }
                            sub.prev_sample = cur;
                        }
                    }
                    self.last_at = now;
                    if max_fps > 0 {
                        self.dcp_seen_nonzero = true;
                        return Some(super::clamp_fps(max_fps));
                    }
                    if self.dcp_seen_nonzero {
                        return Some(0);
                    }
                    if self.cv.is_none() {
                        self.cv = CvDisplayLinkFallback::new();
                    }
                }
            }

            self.last_at = now;
            self.cv.as_mut().and_then(|cv| cv.sample(now))
        }
    }

    impl Drop for PlatformSampler {
        fn drop(&mut self) {
            self.cv.take();
            self.subs.clear();
            if !self.ior_channels_key.is_null() {
                unsafe {
                    CFRelease(self.ior_channels_key);
                }
                self.ior_channels_key = ptr::null();
            }
            self.api.take();
        }
    }
}

#[cfg(windows)]
mod imp {
    use std::time::Instant;
    use windows_sys::Win32::Graphics::Dwm::{DwmGetCompositionTimingInfo, DWM_TIMING_INFO};
    use windows_sys::Win32::Graphics::Gdi::{
        EnumDisplaySettingsW, DEVMODEW, ENUM_CURRENT_SETTINGS,
    };

    const MIN_SAMPLE_DT_SECS: f64 = 0.15;

    pub(super) struct PlatformSampler {
        prev_dwm: Option<(u64, u64)>,
        last_at: Instant,
    }

    fn read_dwm_timing() -> Option<(u64, u64)> {
        let mut info: DWM_TIMING_INFO = unsafe { std::mem::zeroed() };
        info.cbSize = std::mem::size_of::<DWM_TIMING_INFO>() as u32;
        let hr = unsafe { DwmGetCompositionTimingInfo(std::ptr::null_mut(), &raw mut info) };
        if hr >= 0 {
            Some((info.cFrame, info.cRefresh))
        } else {
            None
        }
    }

    fn fallback_refresh_rate() -> Option<u32> {
        let mut devmode: DEVMODEW = unsafe { std::mem::zeroed() };
        devmode.dmSize = std::mem::size_of::<DEVMODEW>() as u16;
        let ok = unsafe {
            EnumDisplaySettingsW(std::ptr::null(), ENUM_CURRENT_SETTINGS, &raw mut devmode)
        };
        if ok != 0 && devmode.dmDisplayFrequency > 1 {
            Some(super::clamp_fps(devmode.dmDisplayFrequency))
        } else {
            None
        }
    }

    impl PlatformSampler {
        pub(super) fn new() -> Self {
            Self {
                prev_dwm: read_dwm_timing(),
                last_at: Instant::now(),
            }
        }

        pub(super) fn sample(&mut self) -> Option<u32> {
            let now = Instant::now();
            let dt = now.duration_since(self.last_at).as_secs_f64();
            if dt < MIN_SAMPLE_DT_SECS {
                return None;
            }
            self.last_at = now;

            if let Some((cur_frame, cur_refresh)) = read_dwm_timing() {
                if let Some((prev_frame, prev_refresh)) = self.prev_dwm {
                    self.prev_dwm = Some((cur_frame, cur_refresh));
                    let d_frame = cur_frame.wrapping_sub(prev_frame);
                    let d_refresh = cur_refresh.wrapping_sub(prev_refresh);
                    if d_frame >= 2 {
                        let fps = ((d_frame as f64) / dt).round() as u32;
                        return Some(super::clamp_fps(fps));
                    }
                    if d_refresh > 0 {
                        let fps = ((d_refresh as f64) / dt).round() as u32;
                        return Some(super::clamp_fps(fps));
                    }
                } else {
                    self.prev_dwm = Some((cur_frame, cur_refresh));
                }
            }

            fallback_refresh_rate()
        }
    }
}

#[cfg(target_os = "linux")]
mod imp {
    use std::ffi::{c_int, c_ulong, c_void, CStr};
    use std::ptr;
    use std::time::Instant;

    const MIN_SAMPLE_DT_SECS: f64 = 0.15;
    const DRM_IOCTL_MODE_GETRESOURCES: c_ulong = 0xC040_64A0;
    const DRM_IOCTL_CRTC_GET_SEQUENCE: c_ulong = 0xC018_643B;
    const XDAMAGE_REPORT_NON_EMPTY: c_int = 1;

    #[repr(C)]
    #[derive(Default)]
    struct DrmModeCardRes {
        fb_id_ptr: u64,
        crtc_id_ptr: u64,
        connector_id_ptr: u64,
        encoder_id_ptr: u64,
        count_fbs: u32,
        count_crtcs: u32,
        count_connectors: u32,
        count_encoders: u32,
        min_width: u32,
        max_width: u32,
        min_height: u32,
        max_height: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct DrmCrtcGetSequence {
        crtc_id: u32,
        active: u32,
        sequence: u64,
        sequence_ns: i64,
    }

    struct DrmCrtc {
        fd: c_int,
        crtc_id: u32,
        prev_seq: u64,
        prev_ns: i64,
    }

    type FnXDamageQueryExtension =
        unsafe extern "C" fn(*mut x11_dl::xlib::Display, *mut c_int, *mut c_int) -> c_int;
    type FnXDamageCreate =
        unsafe extern "C" fn(*mut x11_dl::xlib::Display, c_ulong, c_int) -> c_ulong;
    type FnXDamageDestroy = unsafe extern "C" fn(*mut x11_dl::xlib::Display, c_ulong);
    type FnXDamageSubtract =
        unsafe extern "C" fn(*mut x11_dl::xlib::Display, c_ulong, c_ulong, c_ulong);

    type FnXrrGetScreenInfo =
        unsafe extern "C" fn(*mut x11_dl::xlib::Display, c_ulong) -> *mut c_void;
    type FnXrrConfigCurrentRate = unsafe extern "C" fn(*mut c_void) -> i16;
    type FnXrrFreeScreenConfigInfo = unsafe extern "C" fn(*mut c_void);

    struct XDamageApi {
        dl_handle: *mut c_void,
        damage_destroy: FnXDamageDestroy,
        damage_subtract: FnXDamageSubtract,
        event_base: c_int,
        damage: c_ulong,
    }

    struct XRandrApi {
        dl_handle: *mut c_void,
        get_screen_info: FnXrrGetScreenInfo,
        config_current_rate: FnXrrConfigCurrentRate,
        free_screen_config_info: FnXrrFreeScreenConfigInfo,
    }

    struct X11Fallback {
        xlib: x11_dl::xlib::Xlib,
        display: *mut x11_dl::xlib::Display,
        root: c_ulong,
        xdamage: Option<XDamageApi>,
        xrandr: Option<XRandrApi>,
    }

    unsafe fn dlopen_any(names: &[&CStr]) -> *mut c_void {
        for name in names {
            let h = libc::dlopen(name.as_ptr(), libc::RTLD_LAZY);
            if !h.is_null() {
                return h;
            }
        }
        ptr::null_mut()
    }

    impl X11Fallback {
        fn new() -> Option<Self> {
            let xlib = x11_dl::xlib::Xlib::open().ok()?;
            let display = unsafe { (xlib.XOpenDisplay)(ptr::null()) };
            if display.is_null() {
                return None;
            }
            let root = unsafe { (xlib.XDefaultRootWindow)(display) };

            let xdamage = unsafe {
                let dl = dlopen_any(&[c"libXdamage.so.1", c"libXdamage.so"]);
                if dl.is_null() {
                    None
                } else {
                    let p_q = libc::dlsym(dl, c"XDamageQueryExtension".as_ptr());
                    let p_c = libc::dlsym(dl, c"XDamageCreate".as_ptr());
                    let p_d = libc::dlsym(dl, c"XDamageDestroy".as_ptr());
                    let p_s = libc::dlsym(dl, c"XDamageSubtract".as_ptr());
                    if p_q.is_null() || p_c.is_null() || p_d.is_null() || p_s.is_null() {
                        libc::dlclose(dl);
                        None
                    } else {
                        let q_ext =
                            std::mem::transmute::<*mut c_void, FnXDamageQueryExtension>(p_q);
                        let create = std::mem::transmute::<*mut c_void, FnXDamageCreate>(p_c);
                        let destroy = std::mem::transmute::<*mut c_void, FnXDamageDestroy>(p_d);
                        let subtract = std::mem::transmute::<*mut c_void, FnXDamageSubtract>(p_s);
                        let mut ev_base: c_int = 0;
                        let mut err_base: c_int = 0;
                        if q_ext(display, &raw mut ev_base, &raw mut err_base) != 0 {
                            let dmg = create(display, root, XDAMAGE_REPORT_NON_EMPTY);
                            if dmg != 0 {
                                (xlib.XFlush)(display);
                                Some(XDamageApi {
                                    dl_handle: dl,
                                    damage_destroy: destroy,
                                    damage_subtract: subtract,
                                    event_base: ev_base,
                                    damage: dmg,
                                })
                            } else {
                                libc::dlclose(dl);
                                None
                            }
                        } else {
                            libc::dlclose(dl);
                            None
                        }
                    }
                }
            };

            let xrandr = unsafe {
                let dl = dlopen_any(&[c"libXrandr.so.2", c"libXrandr.so"]);
                if dl.is_null() {
                    None
                } else {
                    let p_g = libc::dlsym(dl, c"XRRGetScreenInfo".as_ptr());
                    let p_r = libc::dlsym(dl, c"XRRConfigCurrentRate".as_ptr());
                    let p_f = libc::dlsym(dl, c"XRRFreeScreenConfigInfo".as_ptr());
                    if p_g.is_null() || p_r.is_null() || p_f.is_null() {
                        libc::dlclose(dl);
                        None
                    } else {
                        Some(XRandrApi {
                            dl_handle: dl,
                            get_screen_info: std::mem::transmute::<*mut c_void, FnXrrGetScreenInfo>(
                                p_g,
                            ),
                            config_current_rate: std::mem::transmute::<
                                *mut c_void,
                                FnXrrConfigCurrentRate,
                            >(p_r),
                            free_screen_config_info: std::mem::transmute::<
                                *mut c_void,
                                FnXrrFreeScreenConfigInfo,
                            >(p_f),
                        })
                    }
                }
            };

            Some(Self {
                xlib,
                display,
                root,
                xdamage,
                xrandr,
            })
        }

        fn sample(&mut self, dt: f64) -> Option<u32> {
            if let Some(ref dmg) = self.xdamage {
                let mut count: u32 = 0;
                unsafe {
                    while (self.xlib.XPending)(self.display) > 0 {
                        let mut ev: x11_dl::xlib::XEvent = std::mem::zeroed();
                        (self.xlib.XNextEvent)(self.display, &raw mut ev);
                        if ev.type_ == dmg.event_base {
                            count = count.saturating_add(1);
                        }
                    }
                    if count > 0 {
                        (dmg.damage_subtract)(self.display, dmg.damage, 0, 0);
                        (self.xlib.XFlush)(self.display);
                    }
                }
                if count >= 2 {
                    let fps = ((count as f64) / dt).round() as u32;
                    return Some(super::clamp_fps(fps));
                }
            }

            if let Some(ref xrr) = self.xrandr {
                unsafe {
                    let cfg = (xrr.get_screen_info)(self.display, self.root);
                    if !cfg.is_null() {
                        let rate = (xrr.config_current_rate)(cfg);
                        (xrr.free_screen_config_info)(cfg);
                        if rate > 1 {
                            return Some(super::clamp_fps(rate as u32));
                        }
                    }
                }
            }

            None
        }
    }

    impl Drop for X11Fallback {
        fn drop(&mut self) {
            unsafe {
                if let Some(dmg) = self.xdamage.take() {
                    if !self.display.is_null() && dmg.damage != 0 {
                        (dmg.damage_destroy)(self.display, dmg.damage);
                    }
                    if !dmg.dl_handle.is_null() {
                        libc::dlclose(dmg.dl_handle);
                    }
                }
                if let Some(xrr) = self.xrandr.take() {
                    if !xrr.dl_handle.is_null() {
                        libc::dlclose(xrr.dl_handle);
                    }
                }
                if !self.display.is_null() {
                    (self.xlib.XCloseDisplay)(self.display);
                }
            }
        }
    }

    pub(super) struct PlatformSampler {
        drm_fds: Vec<c_int>,
        drm_crtcs: Vec<DrmCrtc>,
        x11: Option<X11Fallback>,
        last_at: Instant,
    }

    impl PlatformSampler {
        pub(super) fn new() -> Self {
            const CARDS: [&CStr; 4] = [
                c"/dev/dri/card0",
                c"/dev/dri/card1",
                c"/dev/dri/card2",
                c"/dev/dri/card3",
            ];
            let mut drm_fds = Vec::new();
            let mut drm_crtcs = Vec::new();

            for card in CARDS {
                let fd = unsafe {
                    libc::open(
                        card.as_ptr(),
                        libc::O_RDONLY | libc::O_NONBLOCK | libc::O_CLOEXEC,
                    )
                };
                if fd < 0 {
                    continue;
                }
                let mut res = DrmModeCardRes::default();
                let rc = unsafe { libc::ioctl(fd, DRM_IOCTL_MODE_GETRESOURCES as _, &raw mut res) };
                if rc < 0 || res.count_crtcs == 0 || res.count_crtcs > 64 {
                    unsafe {
                        libc::close(fd);
                    }
                    continue;
                }
                let mut crtcs = vec![0u32; res.count_crtcs as usize];
                res.fb_id_ptr = 0;
                res.connector_id_ptr = 0;
                res.encoder_id_ptr = 0;
                res.count_fbs = 0;
                res.count_connectors = 0;
                res.count_encoders = 0;
                res.crtc_id_ptr = crtcs.as_mut_ptr() as u64;
                let rc2 =
                    unsafe { libc::ioctl(fd, DRM_IOCTL_MODE_GETRESOURCES as _, &raw mut res) };
                if rc2 < 0 {
                    unsafe {
                        libc::close(fd);
                    }
                    continue;
                }
                let count = (res.count_crtcs as usize).min(crtcs.len());
                let mut added = false;
                for &crtc_id in &crtcs[..count] {
                    if crtc_id == 0 {
                        continue;
                    }
                    let mut seq = DrmCrtcGetSequence {
                        crtc_id,
                        ..Default::default()
                    };
                    let ok =
                        unsafe { libc::ioctl(fd, DRM_IOCTL_CRTC_GET_SEQUENCE as _, &raw mut seq) };
                    if ok >= 0 {
                        drm_crtcs.push(DrmCrtc {
                            fd,
                            crtc_id,
                            prev_seq: seq.sequence,
                            prev_ns: seq.sequence_ns,
                        });
                        added = true;
                    }
                }
                if added {
                    drm_fds.push(fd);
                } else {
                    unsafe {
                        libc::close(fd);
                    }
                }
            }

            let x11 = if drm_crtcs.is_empty() {
                X11Fallback::new()
            } else {
                None
            };

            Self {
                drm_fds,
                drm_crtcs,
                x11,
                last_at: Instant::now(),
            }
        }

        pub(super) fn sample(&mut self) -> Option<u32> {
            let now = Instant::now();
            let dt = now.duration_since(self.last_at).as_secs_f64();
            if dt < MIN_SAMPLE_DT_SECS {
                return None;
            }
            self.last_at = now;

            if !self.drm_crtcs.is_empty() {
                let mut max_fps: u32 = 0;
                for crtc in &mut self.drm_crtcs {
                    let mut seq = DrmCrtcGetSequence {
                        crtc_id: crtc.crtc_id,
                        ..Default::default()
                    };
                    let ok = unsafe {
                        libc::ioctl(crtc.fd, DRM_IOCTL_CRTC_GET_SEQUENCE as _, &raw mut seq)
                    };
                    if ok >= 0 && seq.active != 0 {
                        if seq.sequence > crtc.prev_seq && seq.sequence_ns > crtc.prev_ns {
                            let d_seq = (seq.sequence - crtc.prev_seq) as f64;
                            let d_sec = ((seq.sequence_ns - crtc.prev_ns) as f64) * 1e-9;
                            if d_sec > 0.0 {
                                let fps = (d_seq / d_sec).round() as u32;
                                max_fps = max_fps.max(fps);
                            }
                        }
                        crtc.prev_seq = seq.sequence;
                        crtc.prev_ns = seq.sequence_ns;
                    }
                }
                if max_fps > 0 {
                    return Some(super::clamp_fps(max_fps));
                }
                if self.x11.is_none() {
                    self.x11 = X11Fallback::new();
                }
            }

            self.x11.as_mut().and_then(|x11| x11.sample(dt))
        }
    }

    impl Drop for PlatformSampler {
        fn drop(&mut self) {
            self.drm_crtcs.clear();
            for fd in self.drm_fds.drain(..) {
                unsafe {
                    libc::close(fd);
                }
            }
            self.x11.take();
        }
    }
}

#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
mod imp {
    pub(super) struct PlatformSampler;

    impl PlatformSampler {
        pub(super) fn new() -> Self {
            Self
        }

        pub(super) fn sample(&mut self) -> Option<u32> {
            None
        }
    }
}

#[inline]
pub(crate) fn clamp_fps(raw: u32) -> u32 {
    raw.clamp(1, 500)
}

/// Zero-config, app-independent live screen FPS sampler.
pub struct ScreenFpsSampler {
    inner: imp::PlatformSampler,
}

impl Default for ScreenFpsSampler {
    fn default() -> Self {
        Self::new()
    }
}

impl ScreenFpsSampler {
    /// Initializes platform-native display scanout / compositor sampling.
    pub fn new() -> Self {
        Self {
            inner: imp::PlatformSampler::new(),
        }
    }

    /// Samples current screen FPS if sufficient time (`>= 0.15s`) has elapsed since
    /// initialization or the previous sample.
    pub fn sample(&mut self) -> Option<u32> {
        self.inner.sample()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamp_fps_bounds_values() {
        assert_eq!(clamp_fps(0), 1);
        assert_eq!(clamp_fps(60), 60);
        assert_eq!(clamp_fps(120), 120);
        assert_eq!(clamp_fps(9999), 500);
    }

    #[test]
    fn sampler_immediate_call_is_safe_and_respects_min_interval() {
        let mut sampler = ScreenFpsSampler::new();
        assert_eq!(sampler.sample(), None);
    }
}
