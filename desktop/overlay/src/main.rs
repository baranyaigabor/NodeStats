#![cfg_attr(windows, windows_subsystem = "windows")]

mod fps;
mod render;

#[cfg(target_os = "macos")]
extern "C" {
    fn ns_list_apps();
    fn ns_screen_access(request: bool) -> bool;
    fn ns_window_fps(application: *const std::ffi::c_char, measure: bool, display: *mut u32)
        -> i32;
}

use std::io::{self, BufRead};
use std::num::NonZeroU32;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use render::{HudColor, HudLayout, HudRenderer, HudSize, MetricLine, MetricStatus};
use serde_json::Value;
use winit::application::ApplicationHandler;
use winit::dpi::{PhysicalPosition, PhysicalSize};
use winit::event::WindowEvent;
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoop, EventLoopProxy};
use winit::window::{Window, WindowId, WindowLevel};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum Position {
    #[default]
    TopLeft,
    TopRight,
    BottomLeft,
    BottomRight,
}

impl Position {
    fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "top-left" => Some(Self::TopLeft),
            "top-right" => Some(Self::TopRight),
            "bottom-left" => Some(Self::BottomLeft),
            "bottom-right" => Some(Self::BottomRight),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Config {
    position: Position,
    size: HudSize,
    color: HudColor,
    layout: HudLayout,
    opacity: u8,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            position: Position::TopLeft,
            size: HudSize::Standard,
            color: HudColor::Green,
            layout: HudLayout::Vertical,
            opacity: 80,
        }
    }
}

impl Config {
    fn from_json_map(map: &serde_json::Map<String, Value>, fallback: Self) -> Self {
        let position = map
            .get("position")
            .and_then(Value::as_str)
            .and_then(Position::parse)
            .unwrap_or(fallback.position);
        let size = map
            .get("size")
            .and_then(Value::as_str)
            .and_then(HudSize::parse)
            .unwrap_or(fallback.size);
        let color = map
            .get("color")
            .and_then(Value::as_str)
            .and_then(HudColor::parse)
            .unwrap_or(fallback.color);
        let layout = map
            .get("layout")
            .and_then(Value::as_str)
            .and_then(HudLayout::parse)
            .unwrap_or(fallback.layout);
        let opacity = map
            .get("opacity")
            .and_then(|val| {
                val.as_i64()
                    .or_else(|| val.as_f64().map(|f| f.round() as i64))
            })
            .map(|n| n.clamp(30, 100) as u8)
            .unwrap_or(fallback.opacity);

        Self {
            position,
            size,
            color,
            layout,
            opacity,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum IncomingMessage {
    #[cfg(target_os = "macos")]
    Application(std::ffi::CString),
    Config(Config),
    Frame(Vec<MetricLine>),
}

fn value_to_text<'a>(val: &'a Value, default: &'a str) -> String {
    if let Some(s) = val.as_str() {
        s.to_string()
    } else if let Some(i) = val.as_i64() {
        i.to_string()
    } else if let Some(u) = val.as_u64() {
        u.to_string()
    } else if let Some(f) = val.as_f64() {
        format!("{f}")
    } else {
        default.to_string()
    }
}

fn parse_message(line: &str) -> Option<IncomingMessage> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    let Value::Object(map) = serde_json::from_str::<Value>(trimmed).ok()? else {
        return None;
    };
    match map.get("type").and_then(Value::as_str)? {
        #[cfg(target_os = "macos")]
        "application" => Some(IncomingMessage::Application(
            std::ffi::CString::new(map.get("application")?.as_str()?).ok()?,
        )),
        "config" => Some(IncomingMessage::Config(Config::from_json_map(
            &map,
            Config::default(),
        ))),
        "frame" => {
            let lines = match map.get("lines") {
                None => Vec::new(),
                Some(Value::Array(items)) => items
                    .iter()
                    .filter_map(|item| {
                        let obj = item.as_object()?;
                        let metric = obj
                            .get("metric")
                            .and_then(Value::as_str)
                            .map(ToString::to_string);
                        let label = obj
                            .get("label")
                            .map(|v| value_to_text(v, ""))
                            .unwrap_or_default();
                        let value = obj
                            .get("value")
                            .map(|v| value_to_text(v, "--"))
                            .unwrap_or_else(|| "--".to_string());
                        let unit = obj
                            .get("unit")
                            .map(|v| value_to_text(v, ""))
                            .unwrap_or_default();
                        let status = obj
                            .get("status")
                            .and_then(Value::as_str)
                            .and_then(MetricStatus::parse);
                        Some(MetricLine {
                            metric,
                            label,
                            value,
                            unit,
                            status,
                        })
                    })
                    .collect(),
                Some(_) => return None,
            };
            Some(IncomingMessage::Frame(lines))
        }
        _ => None,
    }
}

fn parse_initial_config(raw: &str) -> Option<Config> {
    let Value::Object(map) = serde_json::from_str::<Value>(raw.trim()).ok()? else {
        return None;
    };
    Some(Config::from_json_map(&map, Config::default()))
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum CliAction {
    Run { config: Config, demo: bool },
    ProbeFps,
    Help,
}

fn parse_cli_args<I, S>(args: I) -> CliAction
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut config = Config::default();
    let mut demo = false;
    let mut iter = args.into_iter();
    while let Some(arg) = iter.next() {
        let s = arg.as_ref();
        match s {
            "-h" | "--help" => return CliAction::Help,
            "--demo" => demo = true,
            "--probe-fps" => return CliAction::ProbeFps,
            "--config" => {
                if let Some(next) = iter.next() {
                    if let Some(parsed) = parse_initial_config(next.as_ref()) {
                        config = parsed;
                    }
                }
            }
            _ if s.starts_with("--config=") => {
                if let Some(parsed) = parse_initial_config(&s["--config=".len()..]) {
                    config = parsed;
                }
            }
            _ => {}
        }
    }
    CliAction::Run { config, demo }
}

fn effective_opacity(config_opacity: u8, hovered: bool) -> u8 {
    if hovered {
        10
    } else {
        config_opacity.clamp(30, 100)
    }
}

fn wants_screen_fps(lines: &[MetricLine]) -> bool {
    lines.is_empty() || lines.iter().any(|l| l.label.eq_ignore_ascii_case("FPS"))
}

fn resolve_display_lines(
    lines: &[MetricLine],
    screen_fps: Option<u32>,
    demo_mode: bool,
) -> Vec<MetricLine> {
    lines
        .iter()
        .map(|l| {
            if !demo_mode && l.label.eq_ignore_ascii_case("FPS") {
                MetricLine {
                    metric: l.metric.clone().or_else(|| Some("fps".to_string())),
                    label: if cfg!(target_os = "macos") {
                        l.label.clone()
                    } else {
                        "Hz".to_string()
                    },
                    value: screen_fps.map_or_else(|| "--".to_string(), |f| f.to_string()),
                    unit: l.unit.clone(),
                    status: Some(MetricStatus::from_fps(screen_fps)),
                }
            } else {
                l.clone()
            }
        })
        .collect()
}

fn compute_corner_position(
    position: Position,
    mon_origin: (i32, i32),
    mon_size: (u32, u32),
    win_size: (u32, u32),
    scale_factor: f64,
    is_macos: bool,
) -> (i32, i32) {
    let dpi = if scale_factor.is_finite() && scale_factor > 0.0 {
        scale_factor
    } else {
        1.0
    };
    let margin_x = (16.0 * dpi).round() as i32;
    let margin_bottom = (16.0 * dpi).round() as i32;
    let margin_top = if is_macos {
        (40.0 * dpi).round() as i32
    } else {
        (16.0 * dpi).round() as i32
    };

    let mon_w = mon_size.0 as i32;
    let mon_h = mon_size.1 as i32;
    let win_w = win_size.0 as i32;
    let win_h = win_size.1 as i32;

    let x = match position {
        Position::TopLeft | Position::BottomLeft => mon_origin.0 + margin_x,
        Position::TopRight | Position::BottomRight => {
            (mon_origin.0 + mon_w - win_w - margin_x).max(mon_origin.0)
        }
    };
    let y = match position {
        Position::TopLeft | Position::TopRight => mon_origin.1 + margin_top,
        Position::BottomLeft | Position::BottomRight => {
            (mon_origin.1 + mon_h - win_h - margin_bottom).max(mon_origin.1)
        }
    };
    (x, y)
}

#[cfg(target_os = "macos")]
mod platform {
    use objc2::encode::{Encode, Encoding};
    use objc2::msg_send;
    use objc2::runtime::{AnyClass, AnyObject, Bool};
    use winit::raw_window_handle::{HasWindowHandle, RawWindowHandle};
    use winit::window::Window;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CGPoint {
        x: f64,
        y: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CGSize {
        width: f64,
        height: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CGRect {
        origin: CGPoint,
        size: CGSize,
    }

    unsafe impl Encode for CGPoint {
        const ENCODING: Encoding = Encoding::Struct("CGPoint", &[f64::ENCODING, f64::ENCODING]);
    }

    unsafe impl Encode for CGSize {
        const ENCODING: Encoding = Encoding::Struct("CGSize", &[f64::ENCODING, f64::ENCODING]);
    }

    unsafe impl Encode for CGRect {
        const ENCODING: Encoding =
            Encoding::Struct("CGRect", &[CGPoint::ENCODING, CGSize::ENCODING]);
    }

    unsafe fn appkit_pointers(window: &Window) -> Option<(*mut AnyObject, *mut AnyObject)> {
        let handle = window.window_handle().ok()?;
        let RawWindowHandle::AppKit(appkit) = handle.as_raw() else {
            return None;
        };
        let ns_view = appkit.ns_view.as_ptr().cast::<AnyObject>();
        let ns_window: *mut AnyObject = msg_send![ns_view, window];
        if ns_window.is_null() {
            None
        } else {
            Some((ns_view, ns_window))
        }
    }

    // Above NSScreenSaverWindowLevel (1000) so the HUD stays visible over
    // fullscreen spaces, Metal apps, and CrossOver/Wine games.
    const MACOS_OVERLAY_LEVEL: isize = 1001;
    // CanJoinAllSpaces | Stationary | IgnoresCycle | FullScreenAuxiliary
    const MACOS_COLLECTION_BEHAVIOR: usize = (1 << 0) | (1 << 4) | (1 << 6) | (1 << 8);

    pub(super) fn apply_window_style(window: &Window, opacity: u8, mapped: bool) {
        unsafe {
            let Some((_, ns_window)) = appkit_pointers(window) else {
                return;
            };
            let _: () = msg_send![ns_window, setLevel: MACOS_OVERLAY_LEVEL];
            let _: () = msg_send![ns_window, setCollectionBehavior: MACOS_COLLECTION_BEHAVIOR];
            let _: () = msg_send![ns_window, setIgnoresMouseEvents: Bool::YES];
            let _: () = msg_send![ns_window, setHasShadow: Bool::NO];
            let _: () = msg_send![ns_window, setHidesOnDeactivate: Bool::NO];
            let _: () = msg_send![ns_window, setCanHide: Bool::NO];
            let alpha: f64 = (opacity.clamp(10, 100) as f64) / 100.0;
            let _: () = msg_send![ns_window, setAlphaValue: alpha];
            if mapped {
                let _: () = msg_send![ns_window, orderFrontRegardless];
            }
        }
    }

    pub(super) fn keep_above_fullscreen(window: &Window) {
        unsafe {
            let Some((_, ns_window)) = appkit_pointers(window) else {
                return;
            };
            let _: () = msg_send![ns_window, setLevel: MACOS_OVERLAY_LEVEL];
            let _: () = msg_send![ns_window, setCollectionBehavior: MACOS_COLLECTION_BEHAVIOR];
            let _: () = msg_send![ns_window, orderFrontRegardless];
        }
    }

    pub(super) fn apply_opacity(window: &Window, opacity: u8) {
        unsafe {
            let Some((_, ns_window)) = appkit_pointers(window) else {
                return;
            };
            let alpha: f64 = (opacity.clamp(10, 100) as f64) / 100.0;
            let _: () = msg_send![ns_window, setAlphaValue: alpha];
        }
    }

    pub(super) fn apply_corner_clipping(window: &Window, _size: (u32, u32), _dpi: f64) {
        unsafe {
            let Some((ns_view, ns_window)) = appkit_pointers(window) else {
                return;
            };
            let _: () = msg_send![ns_window, setOpaque: Bool::NO];
            if let Some(ns_color_cls) = AnyClass::get("NSColor") {
                let clear: *mut AnyObject = msg_send![ns_color_cls, clearColor];
                let _: () = msg_send![ns_window, setBackgroundColor: clear];
            }
            let _: () = msg_send![ns_view, setWantsLayer: Bool::YES];
            let layer: *mut AnyObject = msg_send![ns_view, layer];
            if !layer.is_null() {
                let radius: f64 = crate::render::CORNER_RADIUS_LOGICAL as f64;
                let _: () = msg_send![layer, setCornerRadius: radius];
                let _: () = msg_send![layer, setMasksToBounds: Bool::YES];
            }
        }
    }

    pub(super) fn is_cursor_over_window(window: &Window, _win_size: (u32, u32)) -> bool {
        unsafe {
            let Some((_, ns_window)) = appkit_pointers(window) else {
                return false;
            };
            let Some(ns_event_cls) = AnyClass::get("NSEvent") else {
                return false;
            };
            let mouse: CGPoint = msg_send![ns_event_cls, mouseLocation];
            let frame: CGRect = msg_send![ns_window, frame];
            frame.size.width > 0.0
                && frame.size.height > 0.0
                && mouse.x >= frame.origin.x
                && mouse.x <= frame.origin.x + frame.size.width
                && mouse.y >= frame.origin.y
                && mouse.y <= frame.origin.y + frame.size.height
        }
    }
}

#[cfg(windows)]
mod platform {
    use windows_sys::Win32::Foundation::{HWND, POINT, RECT};
    use windows_sys::Win32::Graphics::Dwm::DwmSetWindowAttribute;
    use windows_sys::Win32::Graphics::Gdi::{CreateRoundRectRgn, DeleteObject, SetWindowRgn};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetCursorPos, GetWindowLongW, GetWindowRect, SetLayeredWindowAttributes, SetWindowLongW,
        SetWindowPos, GWL_EXSTYLE, HWND_TOPMOST, LWA_ALPHA, SWP_FRAMECHANGED, SWP_NOACTIVATE,
        SWP_NOMOVE, SWP_NOSIZE, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
        WS_EX_TRANSPARENT,
    };
    use winit::raw_window_handle::{HasWindowHandle, RawWindowHandle};
    use winit::window::Window;

    fn hwnd_for(window: &Window) -> Option<HWND> {
        let handle = window.window_handle().ok()?;
        let RawWindowHandle::Win32(win32) = handle.as_raw() else {
            return None;
        };
        Some(win32.hwnd.get() as HWND)
    }

    pub(super) fn apply_window_style(window: &Window, opacity: u8, _mapped: bool) {
        let Some(hwnd) = hwnd_for(window) else {
            return;
        };
        let alpha = (((opacity.clamp(10, 100) as u32) * 255 + 50) / 100) as u8;
        unsafe {
            let current = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
            let desired =
                current | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_LAYERED | WS_EX_TRANSPARENT;
            SetWindowLongW(hwnd, GWL_EXSTYLE, desired as i32);
            SetLayeredWindowAttributes(hwnd, 0, alpha, LWA_ALPHA);
            SetWindowPos(
                hwnd,
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
    }

    pub(super) fn apply_opacity(window: &Window, opacity: u8) {
        let Some(hwnd) = hwnd_for(window) else {
            return;
        };
        let alpha = (((opacity.clamp(10, 100) as u32) * 255 + 50) / 100) as u8;
        unsafe {
            SetLayeredWindowAttributes(hwnd, 0, alpha, LWA_ALPHA);
        }
    }

    pub(super) fn keep_above_fullscreen(window: &Window) {
        let Some(hwnd) = hwnd_for(window) else {
            return;
        };
        unsafe {
            SetWindowPos(
                hwnd,
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
        }
    }

    pub(super) fn apply_corner_clipping(window: &Window, size: (u32, u32), dpi: f64) {
        let Some(hwnd) = hwnd_for(window) else {
            return;
        };
        const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
        const DWMWCP_ROUND: u32 = 2;
        unsafe {
            let pref = DWMWCP_ROUND;
            let hr = DwmSetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                (&raw const pref).cast(),
                std::mem::size_of::<u32>() as u32,
            );
            if hr != 0 && size.0 > 0 && size.1 > 0 {
                let d = ((crate::render::CORNER_RADIUS_LOGICAL as f64 * 2.0) * dpi)
                    .round()
                    .clamp(2.0, size.0.min(size.1) as f64) as i32;
                let rgn = CreateRoundRectRgn(0, 0, size.0 as i32 + 1, size.1 as i32 + 1, d, d);
                if !rgn.is_null() && SetWindowRgn(hwnd, rgn, 1) == 0 {
                    DeleteObject(rgn);
                }
            }
        }
    }

    pub(super) fn is_cursor_over_window(window: &Window, _win_size: (u32, u32)) -> bool {
        let Some(hwnd) = hwnd_for(window) else {
            return false;
        };
        let mut pt = POINT { x: 0, y: 0 };
        let mut rect = RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        unsafe {
            GetCursorPos(&raw mut pt) != 0
                && GetWindowRect(hwnd, &raw mut rect) != 0
                && pt.x >= rect.left
                && pt.x < rect.right
                && pt.y >= rect.top
                && pt.y < rect.bottom
        }
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use std::ffi::{c_int, c_long, c_uchar, c_uint, c_ulong};
    use std::sync::OnceLock;
    use winit::raw_window_handle::{
        HasDisplayHandle, HasWindowHandle, RawDisplayHandle, RawWindowHandle,
    };
    use winit::window::Window;

    type FnXShapeCombineMask = unsafe extern "C" fn(
        *mut x11_dl::xlib::Display,
        c_ulong,
        c_int,
        c_int,
        c_int,
        c_ulong,
        c_int,
    );

    fn xshape_combine_mask_fn() -> Option<FnXShapeCombineMask> {
        static CACHE: OnceLock<Option<FnXShapeCombineMask>> = OnceLock::new();
        *CACHE.get_or_init(|| unsafe {
            let mut handle = libc::dlopen(c"libXext.so.6".as_ptr(), libc::RTLD_LAZY);
            if handle.is_null() {
                handle = libc::dlopen(c"libXext.so".as_ptr(), libc::RTLD_LAZY);
            }
            if handle.is_null() {
                return None;
            }
            let sym = libc::dlsym(handle, c"XShapeCombineMask".as_ptr());
            if sym.is_null() {
                libc::dlclose(handle);
                return None;
            }
            Some(std::mem::transmute::<
                *mut std::ffi::c_void,
                FnXShapeCombineMask,
            >(sym))
        })
    }

    fn x11_handles(
        window: &Window,
    ) -> Option<(x11_dl::xlib::Xlib, *mut x11_dl::xlib::Display, c_ulong)> {
        let disp_handle = window.display_handle().ok()?;
        let win_handle = window.window_handle().ok()?;
        let (RawDisplayHandle::Xlib(xlib_disp), RawWindowHandle::Xlib(xlib_win)) =
            (disp_handle.as_raw(), win_handle.as_raw())
        else {
            return None;
        };
        let display_nn = xlib_disp.display?;
        if xlib_win.window == 0 {
            return None;
        }
        let xlib = x11_dl::xlib::Xlib::open().ok()?;
        Some((
            xlib,
            display_nn.as_ptr().cast::<x11_dl::xlib::Display>(),
            xlib_win.window,
        ))
    }

    unsafe fn set_opacity_prop(
        xlib: &x11_dl::xlib::Xlib,
        display: *mut x11_dl::xlib::Display,
        xwindow: c_ulong,
        opacity: u8,
    ) {
        let opacity_atom = (xlib.XInternAtom)(display, c"_NET_WM_WINDOW_OPACITY".as_ptr(), 0);
        if opacity_atom != 0 {
            let opacity_u32 =
                ((opacity.clamp(10, 100) as f64 / 100.0) * (u32::MAX as f64)).round() as u32;
            let cardinal: c_ulong = opacity_u32 as c_ulong;
            (xlib.XChangeProperty)(
                display,
                xwindow,
                opacity_atom,
                x11_dl::xlib::XA_CARDINAL,
                32,
                x11_dl::xlib::PropModeReplace,
                (&raw const cardinal).cast::<c_uchar>(),
                1,
            );
        }
    }

    pub(super) fn apply_window_style(window: &Window, opacity: u8, mapped: bool) {
        let Some((xlib, display, xwindow)) = x11_handles(window) else {
            return;
        };

        unsafe {
            set_opacity_prop(&xlib, display, xwindow, opacity);

            let wm_state = (xlib.XInternAtom)(display, c"_NET_WM_STATE".as_ptr(), 0);
            let state_above = (xlib.XInternAtom)(display, c"_NET_WM_STATE_ABOVE".as_ptr(), 0);
            let state_sticky = (xlib.XInternAtom)(display, c"_NET_WM_STATE_STICKY".as_ptr(), 0);
            let state_skip_taskbar =
                (xlib.XInternAtom)(display, c"_NET_WM_STATE_SKIP_TASKBAR".as_ptr(), 0);
            let state_skip_pager =
                (xlib.XInternAtom)(display, c"_NET_WM_STATE_SKIP_PAGER".as_ptr(), 0);

            let atoms = [
                state_above,
                state_sticky,
                state_skip_taskbar,
                state_skip_pager,
            ];
            if wm_state != 0 && atoms.iter().all(|&a| a != 0) {
                (xlib.XChangeProperty)(
                    display,
                    xwindow,
                    wm_state,
                    x11_dl::xlib::XA_ATOM,
                    32,
                    x11_dl::xlib::PropModeReplace,
                    atoms.as_ptr().cast::<c_uchar>(),
                    atoms.len() as i32,
                );

                if mapped {
                    let root = (xlib.XDefaultRootWindow)(display);
                    for pair in atoms.chunks(2) {
                        let mut client_msg: x11_dl::xlib::XClientMessageEvent = std::mem::zeroed();
                        client_msg.type_ = x11_dl::xlib::ClientMessage;
                        client_msg.window = xwindow;
                        client_msg.message_type = wm_state;
                        client_msg.format = 32;
                        let longs = client_msg.data.as_longs_mut();
                        longs[0] = 1; // _NET_WM_STATE_ADD
                        longs[1] = pair[0] as c_long;
                        longs[2] = pair.get(1).copied().unwrap_or(0) as c_long;
                        longs[3] = 1;
                        let mut event = x11_dl::xlib::XEvent {
                            client_message: client_msg,
                        };
                        (xlib.XSendEvent)(
                            display,
                            root,
                            0,
                            x11_dl::xlib::SubstructureRedirectMask
                                | x11_dl::xlib::SubstructureNotifyMask,
                            &raw mut event,
                        );
                    }
                }
            }

            (xlib.XFlush)(display);
        }
    }

    pub(super) fn apply_opacity(window: &Window, opacity: u8) {
        let Some((xlib, display, xwindow)) = x11_handles(window) else {
            return;
        };
        unsafe {
            set_opacity_prop(&xlib, display, xwindow, opacity);
            (xlib.XFlush)(display);
        }
    }

    pub(super) fn apply_corner_clipping(window: &Window, size: (u32, u32), dpi: f64) {
        if size.0 == 0 || size.1 == 0 {
            return;
        }
        let Some(combine_mask) = xshape_combine_mask_fn() else {
            return;
        };
        let Some((xlib, display, xwindow)) = x11_handles(window) else {
            return;
        };

        unsafe {
            let mask = (xlib.XCreatePixmap)(display, xwindow, size.0, size.1, 1);
            if mask == 0 {
                return;
            }
            let gc = (xlib.XCreateGC)(display, mask, 0, std::ptr::null_mut());
            if gc.is_null() {
                (xlib.XFreePixmap)(display, mask);
                return;
            }

            (xlib.XSetForeground)(display, gc, 0);
            (xlib.XFillRectangle)(display, mask, gc, 0, 0, size.0, size.1);

            (xlib.XSetForeground)(display, gc, 1);
            let r = (crate::render::CORNER_RADIUS_LOGICAL as f64 * dpi)
                .round()
                .max(1.0)
                .min((size.0.min(size.1) / 2) as f64) as u32;
            let d = r * 2;
            let w_i = size.0 as i32;
            let h_i = size.1 as i32;
            let d_i = d as i32;
            let r_i = r as i32;

            if d > 0 {
                let full = 360 * 64;
                (xlib.XFillArc)(display, mask, gc, 0, 0, d, d, 0, full);
                (xlib.XFillArc)(display, mask, gc, w_i - d_i, 0, d, d, 0, full);
                (xlib.XFillArc)(display, mask, gc, 0, h_i - d_i, d, d, 0, full);
                (xlib.XFillArc)(display, mask, gc, w_i - d_i, h_i - d_i, d, d, 0, full);
            }
            if size.1 > d {
                (xlib.XFillRectangle)(display, mask, gc, 0, r_i, size.0, size.1 - d);
            }
            if size.0 > d {
                (xlib.XFillRectangle)(display, mask, gc, r_i, 0, size.0 - d, size.1);
            }

            // ShapeBounding = 0, ShapeSet = 0
            combine_mask(display, xwindow, 0, 0, 0, mask, 0);
            (xlib.XFreeGC)(display, gc);
            (xlib.XFreePixmap)(display, mask);
            (xlib.XFlush)(display);
        }
    }

    pub(super) fn is_cursor_over_window(window: &Window, win_size: (u32, u32)) -> bool {
        let Some((xlib, display, xwindow)) = x11_handles(window) else {
            return false;
        };
        let mut root_ret: c_ulong = 0;
        let mut child_ret: c_ulong = 0;
        let mut root_x: c_int = 0;
        let mut root_y: c_int = 0;
        let mut win_x: c_int = 0;
        let mut win_y: c_int = 0;
        let mut mask: c_uint = 0;
        unsafe {
            let ok = (xlib.XQueryPointer)(
                display,
                xwindow,
                &raw mut root_ret,
                &raw mut child_ret,
                &raw mut root_x,
                &raw mut root_y,
                &raw mut win_x,
                &raw mut win_y,
                &raw mut mask,
            );
            ok != 0
                && win_x >= 0
                && win_x < win_size.0 as i32
                && win_y >= 0
                && win_y < win_size.1 as i32
        }
    }

    pub(super) fn keep_above_fullscreen(_window: &Window) {}
}

#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
mod platform {
    use winit::window::Window;

    pub(super) fn apply_window_style(_window: &Window, _opacity: u8, _mapped: bool) {}
    pub(super) fn apply_opacity(_window: &Window, _opacity: u8) {}
    pub(super) fn apply_corner_clipping(_window: &Window, _size: (u32, u32), _dpi: f64) {}
    pub(super) fn keep_above_fullscreen(_window: &Window) {}
    pub(super) fn is_cursor_over_window(_window: &Window, _win_size: (u32, u32)) -> bool {
        false
    }
}

#[derive(Debug)]
enum UserEvent {
    Message(IncomingMessage),
    ScreenFps(Option<u32>),
    Exit,
}

struct WindowState {
    // Declared before `window` so `surface` drops before `window`.
    surface: softbuffer::Surface<Arc<Window>, Arc<Window>>,
    window: Arc<Window>,
    visible: bool,
    last_size: Option<(u32, u32)>,
    last_outer_pos: Option<(i32, i32)>,
    last_position_cfg: Option<Position>,
}

struct OverlayApp {
    config: Config,
    lines: Vec<MetricLine>,
    pixel_buf: Vec<u32>,
    renderer: HudRenderer,
    state: Option<WindowState>,
    should_exit: bool,
    hovered: bool,
    screen_fps: Option<u32>,
    demo_mode: bool,
    fps_wanted: Arc<AtomicBool>,
    #[cfg(target_os = "macos")]
    target_display: u32,
    show_hud: bool,
    #[cfg(target_os = "macos")]
    application: std::ffi::CString,
    last_raise_at: Instant,
}

impl OverlayApp {
    fn new(config: Config, demo_mode: bool, fps_wanted: Arc<AtomicBool>) -> Self {
        Self {
            config,
            lines: Vec::new(),
            pixel_buf: Vec::new(),
            renderer: HudRenderer::new(),
            state: None,
            should_exit: false,
            hovered: false,
            screen_fps: None,
            demo_mode,
            fps_wanted,
            #[cfg(target_os = "macos")]
            target_display: 0,
            show_hud: demo_mode || !cfg!(target_os = "macos"),
            #[cfg(target_os = "macos")]
            application: std::ffi::CString::default(),
            last_raise_at: Instant::now(),
        }
    }

    fn current_opacity(&self) -> u8 {
        effective_opacity(self.config.opacity, self.hovered)
    }

    fn update_position(&mut self, event_loop: &ActiveEventLoop, win_size: (u32, u32), force: bool) {
        let Some(ws) = self.state.as_mut() else {
            return;
        };
        #[cfg(target_os = "macos")]
        let target_monitor = {
            use winit::platform::macos::MonitorHandleExtMacOS;
            event_loop
                .available_monitors()
                .find(|monitor| monitor.native_id() == self.target_display)
        };
        #[cfg(not(target_os = "macos"))]
        let target_monitor: Option<winit::monitor::MonitorHandle> = None;
        let monitor = target_monitor
            .or_else(|| ws.window.current_monitor())
            .or_else(|| event_loop.primary_monitor())
            .or_else(|| event_loop.available_monitors().next());
        let (mon_origin, mon_size, dpi) = if let Some(mon) = monitor {
            let pos = mon.position();
            let sz = mon.size();
            (
                (pos.x, pos.y),
                (sz.width, sz.height),
                ws.window.scale_factor(),
            )
        } else {
            ((0, 0), (1920, 1080), ws.window.scale_factor())
        };

        let target = compute_corner_position(
            self.config.position,
            mon_origin,
            mon_size,
            win_size,
            dpi,
            cfg!(target_os = "macos"),
        );
        if force
            || ws.last_outer_pos != Some(target)
            || ws.last_position_cfg != Some(self.config.position)
        {
            ws.window
                .set_outer_position(PhysicalPosition::new(target.0, target.1));
            ws.last_outer_pos = Some(target);
            ws.last_position_cfg = Some(self.config.position);
        }
    }

    fn render_and_present(&mut self, event_loop: &ActiveEventLoop) {
        if !self.show_hud {
            return;
        }
        let Some(scale_factor) = self.state.as_ref().map(|ws| ws.window.scale_factor()) else {
            return;
        };
        let display_lines = resolve_display_lines(&self.lines, self.screen_fps, self.demo_mode);
        let (width, height) = self.renderer.render(
            &display_lines,
            self.config.size,
            self.config.color,
            self.config.layout,
            scale_factor,
            &mut self.pixel_buf,
        );

        let mut size_changed = false;
        if let Some(ws) = self.state.as_mut() {
            if ws.last_size != Some((width, height)) {
                let _ = ws
                    .window
                    .request_inner_size(PhysicalSize::new(width, height));
                ws.last_size = Some((width, height));
                size_changed = true;
            }
        }

        self.update_position(event_loop, (width, height), size_changed);

        let opacity = self.current_opacity();
        let Some(ws) = self.state.as_mut() else {
            return;
        };
        if size_changed {
            platform::apply_corner_clipping(&ws.window, (width, height), scale_factor);
        }
        let (Some(nz_w), Some(nz_h)) = (NonZeroU32::new(width), NonZeroU32::new(height)) else {
            return;
        };
        if ws.surface.resize(nz_w, nz_h).is_ok() {
            if let Ok(mut buffer) = ws.surface.buffer_mut() {
                let copy_len = buffer.len().min(self.pixel_buf.len());
                buffer[..copy_len].copy_from_slice(&self.pixel_buf[..copy_len]);
                let _ = buffer.present();
            }
        }

        if !ws.visible {
            ws.window.set_visible(true);
            ws.visible = true;
            platform::apply_window_style(&ws.window, opacity, true);
            platform::apply_corner_clipping(&ws.window, (width, height), scale_factor);
        }
    }
}

impl ApplicationHandler<UserEvent> for OverlayApp {
    fn resumed(&mut self, event_loop: &ActiveEventLoop) {
        if self.should_exit {
            event_loop.exit();
            return;
        }
        if self.state.is_some() {
            return;
        }

        let display_lines = resolve_display_lines(&self.lines, self.screen_fps, self.demo_mode);
        let (init_w, init_h) = self.renderer.render(
            &display_lines,
            self.config.size,
            self.config.color,
            self.config.layout,
            1.0,
            &mut self.pixel_buf,
        );

        let mut attrs = Window::default_attributes()
            .with_title("NodeStats Performance Monitor")
            .with_decorations(false)
            .with_resizable(false)
            .with_active(false)
            .with_visible(false)
            .with_window_level(WindowLevel::AlwaysOnTop)
            .with_inner_size(PhysicalSize::new(init_w, init_h));

        #[cfg(target_os = "macos")]
        {
            use winit::platform::macos::WindowAttributesExtMacOS;
            attrs = attrs.with_has_shadow(false);
        }

        #[cfg(windows)]
        {
            use winit::platform::windows::WindowAttributesExtWindows;
            attrs = attrs.with_skip_taskbar(true);
        }

        #[cfg(target_os = "linux")]
        {
            use winit::platform::x11::{WindowAttributesExtX11, WindowType};
            attrs = attrs.with_x11_window_type(vec![WindowType::Notification, WindowType::Utility]);
        }

        let Ok(window) = event_loop.create_window(attrs) else {
            event_loop.exit();
            return;
        };
        let _ = window.set_cursor_hittest(false);
        platform::apply_window_style(&window, self.current_opacity(), false);

        let window = Arc::new(window);
        let Ok(context) = softbuffer::Context::new(window.clone()) else {
            event_loop.exit();
            return;
        };
        let Ok(surface) = softbuffer::Surface::new(&context, window.clone()) else {
            event_loop.exit();
            return;
        };

        let init_dpi = window.scale_factor();
        platform::apply_corner_clipping(&window, (init_w, init_h), init_dpi);

        self.state = Some(WindowState {
            surface,
            window,
            visible: false,
            last_size: None,
            last_outer_pos: None,
            last_position_cfg: None,
        });

        self.render_and_present(event_loop);
    }

    fn user_event(&mut self, event_loop: &ActiveEventLoop, event: UserEvent) {
        match event {
            UserEvent::Exit => {
                self.should_exit = true;
                self.state = None;
                event_loop.exit();
            }
            #[cfg(target_os = "macos")]
            UserEvent::Message(IncomingMessage::Application(target)) => {
                self.application = target;
            }
            UserEvent::Message(IncomingMessage::Config(next_cfg)) => {
                let prev = self.config;
                self.config = next_cfg;
                if prev.opacity != self.config.opacity {
                    let opacity = self.current_opacity();
                    if let Some(ws) = self.state.as_ref() {
                        platform::apply_opacity(&ws.window, opacity);
                    }
                }
                if prev != self.config {
                    self.render_and_present(event_loop);
                }
            }
            UserEvent::Message(IncomingMessage::Frame(next_lines)) => {
                self.fps_wanted
                    .store(wants_screen_fps(&next_lines), Ordering::Relaxed);
                if self.lines != next_lines {
                    self.lines = next_lines;
                    self.render_and_present(event_loop);
                }
            }
            UserEvent::ScreenFps(next_fps) => {
                let prev = self.screen_fps;
                self.screen_fps = next_fps;
                if prev != self.screen_fps
                    && self
                        .lines
                        .iter()
                        .any(|l| l.label.eq_ignore_ascii_case("FPS"))
                {
                    self.render_and_present(event_loop);
                }
            }
        }
    }

    fn window_event(
        &mut self,
        event_loop: &ActiveEventLoop,
        _window_id: WindowId,
        event: WindowEvent,
    ) {
        match event {
            WindowEvent::CloseRequested => {
                self.should_exit = true;
                self.state = None;
                event_loop.exit();
            }
            WindowEvent::RedrawRequested | WindowEvent::ScaleFactorChanged { .. } => {
                self.render_and_present(event_loop);
            }
            WindowEvent::Resized(phys) => {
                if let Some(expected) = self.state.as_ref().and_then(|ws| ws.last_size) {
                    if (phys.width, phys.height) == expected {
                        self.update_position(event_loop, expected, false);
                    }
                }
                if let Some(ws) = self.state.as_ref() {
                    let dpi = ws.window.scale_factor();
                    platform::apply_corner_clipping(&ws.window, (phys.width, phys.height), dpi);
                }
            }
            _ => {}
        }
    }

    fn about_to_wait(&mut self, event_loop: &ActiveEventLoop) {
        if self.should_exit {
            self.state = None;
            event_loop.exit();
            return;
        }
        #[cfg(target_os = "macos")]
        if !self.demo_mode {
            let previous_display = self.target_display;
            let reading = unsafe {
                ns_window_fps(
                    self.application.as_ptr(),
                    !self.lines.is_empty() && self.fps_wanted.load(Ordering::Relaxed),
                    &mut self.target_display,
                )
            };
            let visible = !self.lines.is_empty() && reading != -2;
            let fps = u32::try_from(reading).ok();
            let changed = self.screen_fps != fps
                || self.show_hud != visible
                || previous_display != self.target_display;
            self.screen_fps = fps;
            self.show_hud = visible;
            if changed {
                if visible {
                    self.render_and_present(event_loop);
                } else if let Some(ws) = self.state.as_mut() {
                    ws.visible = false;
                    ws.window.set_visible(false);
                }
            }
            event_loop.set_control_flow(ControlFlow::WaitUntil(
                Instant::now() + Duration::from_millis(10),
            ));
            if !visible {
                return;
            }
        }
        if let Some(ws) = self.state.as_ref() {
            if ws.visible {
                if self.last_raise_at.elapsed() >= Duration::from_secs(1) {
                    platform::keep_above_fullscreen(&ws.window);
                    self.last_raise_at = Instant::now();
                }
                let now_hovered =
                    platform::is_cursor_over_window(&ws.window, ws.last_size.unwrap_or((1, 1)));
                if now_hovered != self.hovered {
                    self.hovered = now_hovered;
                    let opacity = effective_opacity(self.config.opacity, self.hovered);
                    platform::apply_opacity(&ws.window, opacity);
                }
                event_loop.set_control_flow(ControlFlow::WaitUntil(
                    Instant::now() + Duration::from_millis(10),
                ));
                return;
            }
        }
        event_loop.set_control_flow(ControlFlow::Wait);
    }
}

fn spawn_stdin_reader(proxy: EventLoopProxy<UserEvent>) {
    thread::spawn(move || {
        let stdin = io::stdin();
        for line_res in stdin.lock().lines() {
            match line_res {
                Ok(line) => {
                    if let Some(msg) = parse_message(&line) {
                        if proxy.send_event(UserEvent::Message(msg)).is_err() {
                            return;
                        }
                    }
                }
                Err(_) => break,
            }
        }
        let _ = proxy.send_event(UserEvent::Exit);
    });
}

const OVERLAY_FPS_TICK_INTERVAL: Duration = Duration::from_millis(200);

fn spawn_fps_ticker(
    proxy: EventLoopProxy<UserEvent>,
    fps_wanted: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
) {
    thread::spawn(move || {
        let mut sampler: Option<fps::ScreenFpsSampler> = None;
        while !stop.load(Ordering::Relaxed) {
            if !fps_wanted.load(Ordering::Relaxed) {
                sampler = None;
                thread::sleep(Duration::from_millis(500));
                continue;
            }

            if sampler.is_none() {
                sampler = Some(fps::ScreenFpsSampler::new());
                thread::sleep(OVERLAY_FPS_TICK_INTERVAL);
                if stop.load(Ordering::Relaxed) || !fps_wanted.load(Ordering::Relaxed) {
                    continue;
                }
            }

            let reading = sampler.as_mut().and_then(fps::ScreenFpsSampler::sample);
            if proxy.send_event(UserEvent::ScreenFps(reading)).is_err() {
                return;
            }

            thread::sleep(OVERLAY_FPS_TICK_INTERVAL);
        }
    });
}

fn spawn_demo_feeder(proxy: EventLoopProxy<UserEvent>) {
    thread::spawn(move || {
        let mut tick: u64 = 0;
        loop {
            let fps = 116 + ((tick * 3) % 9);
            let cpu = 22 + ((tick * 7) % 31);
            let gpu = 38 + ((tick * 5) % 39);
            let ram = 61 + (tick % 8);
            let temp = 56 + ((tick * 2) % 13);

            let lines = vec![
                MetricLine {
                    metric: Some("fps".to_string()),
                    label: "FPS".to_string(),
                    value: fps.to_string(),
                    unit: String::new(),
                    status: None,
                },
                MetricLine {
                    metric: Some("cpu".to_string()),
                    label: "CPU".to_string(),
                    value: cpu.to_string(),
                    unit: "%".to_string(),
                    status: None,
                },
                MetricLine {
                    metric: Some("gpu".to_string()),
                    label: "GPU".to_string(),
                    value: gpu.to_string(),
                    unit: "%".to_string(),
                    status: None,
                },
                MetricLine {
                    metric: Some("memory".to_string()),
                    label: "RAM".to_string(),
                    value: ram.to_string(),
                    unit: "%".to_string(),
                    status: None,
                },
                MetricLine {
                    metric: Some("temperature".to_string()),
                    label: "TEMP".to_string(),
                    value: temp.to_string(),
                    unit: "\u{00B0}C".to_string(),
                    status: None,
                },
            ];

            if proxy
                .send_event(UserEvent::Message(IncomingMessage::Frame(lines)))
                .is_err()
            {
                return;
            }
            tick = tick.wrapping_add(1);
            thread::sleep(OVERLAY_FPS_TICK_INTERVAL);
        }
    });
}

fn print_help() {
    println!(
        "nodestats-overlay {}\n\
         Click-through performance HUD for NodeStats Desktop.\n\n\
         USAGE:\n\
           nodestats-overlay [--config '<json>'] [--demo] [--probe-fps]\n\n\
         OPTIONS:\n\
           --config '<json>'  Initial HUD configuration JSON\n\
           --demo             Display synthetic cycling metrics (ignores stdin)\n\
           --probe-fps        Sample live screen FPS once (~500ms) and exit\n\
           -h, --help         Print this help message",
        env!("CARGO_PKG_VERSION")
    );
}

fn main() {
    #[cfg(target_os = "macos")]
    if let Some(action @ ("--check-screen-access" | "--request-screen-access")) =
        std::env::args().nth(1).as_deref()
    {
        println!("{}", unsafe {
            ns_screen_access(action == "--request-screen-access")
        });
        return;
    }
    #[cfg(target_os = "macos")]
    if std::env::args().nth(1).as_deref() == Some("--list-apps") {
        unsafe {
            ns_list_apps();
        }
        return;
    }
    let (initial_config, demo_mode) = match parse_cli_args(std::env::args().skip(1)) {
        CliAction::Help => {
            print_help();
            return;
        }
        CliAction::ProbeFps => {
            let mut sampler = fps::ScreenFpsSampler::new();
            thread::sleep(Duration::from_millis(500));
            match sampler.sample() {
                Some(fps) => println!("FPS: {fps}"),
                None => println!("FPS: --"),
            }
            return;
        }
        CliAction::Run { config, demo } => (config, demo),
    };

    let mut builder = EventLoop::<UserEvent>::with_user_event();

    #[cfg(target_os = "macos")]
    {
        use winit::platform::macos::{ActivationPolicy, EventLoopBuilderExtMacOS};
        builder.with_activation_policy(ActivationPolicy::Accessory);
        builder.with_default_menu(false);
        builder.with_activate_ignoring_other_apps(false);
    }

    let Ok(event_loop) = builder.build() else {
        return;
    };
    event_loop.set_control_flow(ControlFlow::Wait);

    let fps_wanted = Arc::new(AtomicBool::new(!demo_mode && wants_screen_fps(&[])));
    let stop_fps = Arc::new(AtomicBool::new(false));
    let proxy = event_loop.create_proxy();

    if demo_mode {
        spawn_demo_feeder(proxy);
    } else {
        spawn_stdin_reader(proxy.clone());
        if !cfg!(target_os = "macos") {
            spawn_fps_ticker(proxy, fps_wanted.clone(), stop_fps.clone());
        }
    }

    let mut app = OverlayApp::new(initial_config, demo_mode, fps_wanted);
    let _ = event_loop.run_app(&mut app);
    stop_fps.store(true, Ordering::Relaxed);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_full_config_message() {
        let raw = r#"{"type":"config","position":"bottom-right","size":"Large","color":"cyan","layout":"horizontal","opacity":90}"#;
        let parsed = parse_message(raw).expect("expected valid config message");
        assert_eq!(
            parsed,
            IncomingMessage::Config(Config {
                position: Position::BottomRight,
                size: HudSize::Large,
                color: HudColor::Cyan,
                layout: HudLayout::Horizontal,
                opacity: 90,
            })
        );
    }

    #[test]
    fn config_defaults_clamp_and_ignore_unknown_fields() {
        let raw = r#"{"type":"config","position":"unknown-corner","color":"orange","opacity":5,"extra":"ignored"}"#;
        let parsed = parse_message(raw).expect("expected valid config with defaults");
        assert_eq!(
            parsed,
            IncomingMessage::Config(Config {
                position: Position::TopLeft,
                size: HudSize::Standard,
                color: HudColor::Orange,
                layout: HudLayout::Vertical,
                opacity: 30,
            })
        );

        let over = parse_message(r#"{"type":"config","opacity":150}"#).unwrap();
        assert_eq!(
            over,
            IncomingMessage::Config(Config {
                opacity: 100,
                ..Config::default()
            })
        );

        assert!(parse_message("").is_none());
        assert!(parse_message("not-json").is_none());
        assert!(parse_message(r#"{"type":"unknown"}"#).is_none());
    }

    #[test]
    fn parses_frame_message_and_handles_empty_lines() {
        let raw = r#"{"type":"frame","lines":[{"metric":"cpu","label":"CPU","value":"34","unit":"%","status":"good"},{"label":"TEMP","value":"62","unit":"°C","status":"tempered"},{"label":"FPS","value":"--","unit":""}],"extra":true}"#;
        let parsed = parse_message(raw).expect("expected valid frame");
        assert_eq!(
            parsed,
            IncomingMessage::Frame(vec![
                MetricLine {
                    metric: Some("cpu".to_string()),
                    label: "CPU".to_string(),
                    value: "34".to_string(),
                    unit: "%".to_string(),
                    status: Some(MetricStatus::Good),
                },
                MetricLine {
                    metric: None,
                    label: "TEMP".to_string(),
                    value: "62".to_string(),
                    unit: "°C".to_string(),
                    status: Some(MetricStatus::Tempered),
                },
                MetricLine {
                    metric: None,
                    label: "FPS".to_string(),
                    value: "--".to_string(),
                    unit: String::new(),
                    status: None,
                },
            ])
        );

        let mut renderer = HudRenderer::new();
        let mut buf = Vec::new();
        let (w, h) = renderer.render(
            &[],
            HudSize::Standard,
            HudColor::Green,
            HudLayout::Vertical,
            2.0,
            &mut buf,
        );
        assert!(w > 0 && h > 0);
        assert_eq!(buf.len(), (w * h) as usize);
    }

    #[test]
    fn effective_opacity_drops_to_ten_percent_on_hover() {
        assert_eq!(effective_opacity(80, false), 80);
        assert_eq!(effective_opacity(80, true), 10);
        assert_eq!(effective_opacity(15, false), 30);
        assert_eq!(effective_opacity(150, false), 100);
        assert_eq!(effective_opacity(30, true), 10);
        assert_eq!(effective_opacity(100, true), 10);
    }

    #[test]
    fn screen_fps_wanted_and_line_override() {
        assert!(wants_screen_fps(&[]));
        let cpu_only = vec![MetricLine {
            metric: Some("cpu".to_string()),
            label: "CPU".to_string(),
            value: "25".to_string(),
            unit: "%".to_string(),
            status: Some(MetricStatus::Good),
        }];
        assert!(!wants_screen_fps(&cpu_only));

        let with_fps = vec![
            MetricLine {
                metric: None,
                label: "fps".to_string(),
                value: "--".to_string(),
                unit: String::new(),
                status: None,
            },
            MetricLine {
                metric: Some("cpu".to_string()),
                label: "CPU".to_string(),
                value: "25".to_string(),
                unit: "%".to_string(),
                status: Some(MetricStatus::Good),
            },
        ];
        assert!(wants_screen_fps(&with_fps));

        let resolved_some = resolve_display_lines(&with_fps, Some(120), false);
        assert_eq!(resolved_some[0].value, "120");
        assert_eq!(resolved_some[0].unit, "");
        assert_eq!(resolved_some[0].status, Some(MetricStatus::Good));
        assert_eq!(resolved_some[1].value, "25");

        assert_eq!(
            resolve_display_lines(&with_fps, Some(45), false)[0].status,
            Some(MetricStatus::Good)
        );
        assert_eq!(
            resolve_display_lines(&with_fps, Some(30), false)[0].status,
            Some(MetricStatus::Tempered)
        );
        assert_eq!(
            resolve_display_lines(&with_fps, Some(25), false)[0].status,
            Some(MetricStatus::Tempered)
        );
        assert_eq!(
            resolve_display_lines(&with_fps, Some(24), false)[0].status,
            Some(MetricStatus::Overloaded)
        );

        let resolved_none = resolve_display_lines(&with_fps, None, false);
        assert_eq!(resolved_none[0].value, "--");
        assert_eq!(resolved_none[0].status, Some(MetricStatus::Unknown));

        let demo_lines = vec![MetricLine {
            metric: Some("fps".to_string()),
            label: "FPS".to_string(),
            value: "119".to_string(),
            unit: String::new(),
            status: None,
        }];
        let resolved_demo = resolve_display_lines(&demo_lines, None, true);
        assert_eq!(resolved_demo[0].value, "119");
        assert_eq!(resolved_demo[0].status, None);
    }

    #[test]
    fn computes_corner_positions_and_macos_menubar_offset() {
        let tl_mac = compute_corner_position(
            Position::TopLeft,
            (0, 0),
            (2880, 1800),
            (300, 200),
            2.0,
            true,
        );
        assert_eq!(tl_mac.0, 32);
        assert!(tl_mac.1 >= 72, "macOS top margin at 2x DPI must be >= 72px");

        let br = compute_corner_position(
            Position::BottomRight,
            (100, 50),
            (1920, 1080),
            (200, 120),
            1.0,
            false,
        );
        assert_eq!(br, (100 + 1920 - 200 - 16, 50 + 1080 - 120 - 16));
    }

    #[test]
    fn parses_cli_flags() {
        let action = parse_cli_args([
            "--config",
            r#"{"position":"top-right","size":"Compact","color":"yellow"}"#,
            "--demo",
        ]);
        assert_eq!(
            action,
            CliAction::Run {
                config: Config {
                    position: Position::TopRight,
                    size: HudSize::Compact,
                    color: HudColor::Yellow,
                    layout: HudLayout::Vertical,
                    opacity: 80,
                },
                demo: true,
            }
        );
        assert_eq!(parse_cli_args(["--probe-fps"]), CliAction::ProbeFps);
        assert_eq!(parse_cli_args(["--help"]), CliAction::Help);
    }
}
