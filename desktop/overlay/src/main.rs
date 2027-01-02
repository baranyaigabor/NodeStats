#![cfg_attr(windows, windows_subsystem = "windows")]

mod app_metrics;
#[cfg(any(windows, target_os = "linux"))]
mod desktop_target;
mod fps;
#[cfg(any(windows, target_os = "linux"))]
mod frame_capture;
#[cfg(any(windows, target_os = "linux", test))]
mod frametime;
#[cfg(any(windows, test))]
#[path = "frame_capture/presentmon_csv.rs"]
mod presentmon_csv;
mod render;
#[cfg(target_os = "linux")]
mod wayland;

#[cfg(target_os = "macos")]
extern "C" {
    fn ns_list_apps();
    fn ns_screen_access(request: bool) -> bool;
    fn ns_overlay_observe(
        callback: extern "C" fn(*const std::ffi::c_void),
        context: *const std::ffi::c_void,
    ) -> *mut std::ffi::c_void;
    fn ns_overlay_unobserve(token: *mut std::ffi::c_void);
    fn ns_window_fps(
        application: *const std::ffi::c_char,
        measure: bool,
        refresh_window: bool,
        preferred_pid: libc::pid_t,
        display: *mut u32,
        foreground_pid: *mut libc::pid_t,
    ) -> i32;
}

use std::io::{self, BufRead};
use std::num::NonZeroU32;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use render::{HudColor, HudLayout, HudRenderer, HudSize, MetricHistory, MetricLine, MetricStatus};
use serde_json::Value;
use winit::application::ApplicationHandler;
use winit::dpi::{PhysicalPosition, PhysicalSize};
use winit::event::WindowEvent;
#[cfg(target_os = "macos")]
use winit::event_loop::EventLoopProxy;
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoop};
use winit::window::{Window, WindowId, WindowLevel};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum Position {
    #[default]
    TopLeft,
    TopRight,
    BottomLeft,
    BottomRight,
    AboveTaskbar,
}

impl Position {
    fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "top-left" => Some(Self::TopLeft),
            "top-right" => Some(Self::TopRight),
            "bottom-left" => Some(Self::BottomLeft),
            "bottom-right" => Some(Self::BottomRight),
            "above-taskbar" => Some(Self::AboveTaskbar),
            _ => None,
        }
    }
}

/// A screen rectangle in physical pixels: origin followed by size.
type Rect = ((i32, i32), (u32, u32));

/// Builds a rectangle from its edges, rejecting empty or inverted ones.
#[cfg(any(windows, test))]
fn rect_from_edges(left: i32, top: i32, right: i32, bottom: i32) -> Option<Rect> {
    let width = u32::try_from(i64::from(right) - i64::from(left))
        .ok()
        .filter(|width| *width > 0)?;
    let height = u32::try_from(i64::from(bottom) - i64::from(top))
        .ok()
        .filter(|height| *height > 0)?;
    Some(((left, top), (width, height)))
}

/// Chooses the rectangle a corner preset is measured against. Only the
/// above-taskbar preset uses the work area, and only when the platform reports one.
fn placement_area(position: Position, monitor: Rect, work_area: Option<Rect>) -> Rect {
    match (position, work_area) {
        (Position::AboveTaskbar, Some(work_area)) => work_area,
        _ => monitor,
    }
}

/// The part of a monitor that the taskbar does not cover, when the platform exposes it.
#[cfg(windows)]
fn work_area(origin: (i32, i32), size: (u32, u32)) -> Option<Rect> {
    platform::work_area(origin, size)
}

#[cfg(not(windows))]
fn work_area(_origin: (i32, i32), _size: (u32, u32)) -> Option<Rect> {
    None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum MetricScope {
    #[default]
    System,
    App,
}

impl MetricScope {
    fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "system" => Some(Self::System),
            "app" => Some(Self::App),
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
    graphs: bool,
    scope: MetricScope,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            position: Position::TopLeft,
            size: HudSize::Standard,
            color: HudColor::Green,
            layout: HudLayout::Vertical,
            opacity: 80,
            graphs: false,
            scope: MetricScope::System,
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
        let graphs = map
            .get("graphs")
            .and_then(Value::as_bool)
            .unwrap_or(fallback.graphs);
        let scope = map
            .get("metricScope")
            .and_then(Value::as_str)
            .and_then(MetricScope::parse)
            .unwrap_or(fallback.scope);

        Self {
            position,
            size,
            color,
            layout,
            opacity,
            graphs,
            scope,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum IncomingMessage {
    Application(std::ffi::CString),
    Config(Config),
    Frame {
        lines: Vec<MetricLine>,
        #[cfg(target_os = "macos")]
        metal_fps: Option<MetalFps>,
    },
}

#[cfg(target_os = "macos")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct MetalFps {
    pid: libc::pid_t,
    fps: u32,
    at_ms: u64,
}

#[cfg(target_os = "macos")]
impl MetalFps {
    fn from_json(value: &Value) -> Option<Self> {
        let pid = libc::pid_t::try_from(value.get("pid")?.as_i64()?).ok()?;
        let fps = value.get("value")?.as_f64()?;
        let at_ms = value.get("at")?.as_u64()?;
        (pid > 0 && fps.is_finite() && fps > 0.0 && fps <= u32::MAX as f64).then(|| Self {
            pid,
            fps: (fps.round() as u32).max(1),
            at_ms,
        })
    }

    fn is_fresh_at(self, now_ms: u64) -> bool {
        self.at_ms <= now_ms.saturating_add(100) && now_ms.saturating_sub(self.at_ms) <= 3_000
    }

    fn is_fresh(self) -> bool {
        std::time::UNIX_EPOCH
            .elapsed()
            .is_ok_and(|now| self.is_fresh_at(now.as_millis() as u64))
    }
}

#[cfg(any(target_os = "macos", test))]
fn metal_fps_matches_tree(reading_pid: i32, foreground_pid: i32, descendants: &[u32]) -> bool {
    if reading_pid <= 0 || foreground_pid <= 0 {
        return false;
    }
    if reading_pid == foreground_pid {
        return true;
    }
    u32::try_from(reading_pid).is_ok_and(|pid| descendants.contains(&pid))
}

fn should_apply_app_scope(application: &[u8], scope: MetricScope) -> bool {
    !application.is_empty() && scope == MetricScope::App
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
            Some(IncomingMessage::Frame {
                lines,
                #[cfg(target_os = "macos")]
                metal_fps: map.get("metalFps").and_then(MetalFps::from_json),
            })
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
    lines.iter().any(|l| l.label.eq_ignore_ascii_case("FPS"))
}

#[cfg(any(windows, target_os = "linux"))]
fn wants_frame_statistics(lines: &[MetricLine]) -> bool {
    lines.iter().any(frametime::is_statistic_line)
}

#[cfg(not(any(windows, target_os = "linux")))]
fn wants_frame_statistics(_lines: &[MetricLine]) -> bool {
    false
}

fn wants_capture(lines: &[MetricLine]) -> bool {
    wants_screen_fps(lines) || wants_frame_statistics(lines)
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
                    label: l.label.clone(),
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
        Position::TopRight | Position::BottomRight | Position::AboveTaskbar => {
            (mon_origin.0 + mon_w - win_w - margin_x).max(mon_origin.0)
        }
    };
    let y = match position {
        Position::TopLeft | Position::TopRight => mon_origin.1 + margin_top,
        Position::BottomLeft | Position::BottomRight | Position::AboveTaskbar => {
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
    use windows_sys::Win32::Graphics::Gdi::{
        CreateRoundRectRgn, DeleteObject, GetMonitorInfoW, MonitorFromPoint, SetWindowRgn,
        MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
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

    pub(super) fn work_area(origin: (i32, i32), size: (u32, u32)) -> Option<super::Rect> {
        let center = POINT {
            x: origin.0.saturating_add(i32::try_from(size.0 / 2).ok()?),
            y: origin.1.saturating_add(i32::try_from(size.1 / 2).ok()?),
        };
        unsafe {
            let monitor = MonitorFromPoint(center, MONITOR_DEFAULTTONEAREST);
            if monitor.is_null() {
                return None;
            }
            let mut info: MONITORINFO = std::mem::zeroed();
            info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
            if GetMonitorInfoW(monitor, &raw mut info) == 0 {
                return None;
            }
            let work = info.rcWork;
            super::rect_from_edges(work.left, work.top, work.right, work.bottom)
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

    fn xlib() -> Option<&'static x11_dl::xlib::Xlib> {
        static CACHE: OnceLock<Option<x11_dl::xlib::Xlib>> = OnceLock::new();
        CACHE.get_or_init(|| x11_dl::xlib::Xlib::open().ok()).as_ref()
    }

    fn x11_handles(
        window: &Window,
    ) -> Option<(&'static x11_dl::xlib::Xlib, *mut x11_dl::xlib::Display, c_ulong)> {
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
        let xlib = xlib()?;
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

    pub(super) fn uses_xwayland() -> bool {
        std::env::var_os("WAYLAND_DISPLAY").is_some()
            || std::env::var("XDG_SESSION_TYPE").is_ok_and(|session| session == "wayland")
    }

    pub(super) fn apply_window_style(window: &Window, opacity: u8, mapped: bool) {
        let Some((xlib, display, xwindow)) = x11_handles(window) else {
            return;
        };

        unsafe {
            set_opacity_prop(&xlib, display, xwindow, opacity);
            if uses_xwayland() {
                if mapped {
                    (xlib.XRaiseWindow)(display, xwindow);
                }
                (xlib.XFlush)(display);
                return;
            }

            // Mark the window as non-input before mapping it on a managed X11 desktop.
            let mut hints = x11_dl::xlib::XWMHints {
                flags: x11_dl::xlib::InputHint,
                input: 0,
                ..std::mem::zeroed()
            };
            (xlib.XSetWMHints)(display, xwindow, &mut hints);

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

    pub(super) fn keep_above_fullscreen(window: &Window) {
        if uses_xwayland() {
            if let Some((xlib, display, xwindow)) = x11_handles(window) {
                unsafe {
                    (xlib.XRaiseWindow)(display, xwindow);
                    (xlib.XFlush)(display);
                }
            }
        }
    }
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
    #[cfg(any(windows, target_os = "linux"))]
    CapturedFrames(
        Option<desktop_target::FrameTarget>,
        frame_capture::FrameReading,
    ),
    ContextChanged,
    Exit,
}

#[derive(PartialEq)]
struct HudVisual {
    lines: Vec<MetricLine>,
    size: HudSize,
    color: HudColor,
    layout: HudLayout,
    graphs: bool,
    scope_app: bool,
    history_revision: u64,
    scale_factor: f64,
}

struct WindowState {
    // Declared before `window` so `surface` drops before `window`.
    surface: softbuffer::Surface<Arc<Window>, Arc<Window>>,
    window: Arc<Window>,
    visible: bool,
    last_size: Option<(u32, u32)>,
    last_outer_pos: Option<(i32, i32)>,
    last_position_cfg: Option<Position>,
    visual: Option<HudVisual>,
    surface_size: Option<(NonZeroU32, NonZeroU32)>,
}

struct OverlayApp {
    config: Config,
    lines: Vec<MetricLine>,
    pixel_buf: Vec<u32>,
    renderer: HudRenderer,
    history: MetricHistory,
    history_dirty: bool,
    state: Option<WindowState>,
    should_exit: bool,
    hovered: bool,
    screen_fps: Option<u32>,
    demo_mode: bool,
    fps_wanted: bool,
    #[cfg(target_os = "macos")]
    target_display: u32,
    #[cfg(any(windows, target_os = "linux"))]
    foreground: desktop_target::ForegroundTracker,
    #[cfg(any(windows, target_os = "linux"))]
    target_center: Option<(i32, i32)>,
    #[cfg(any(windows, target_os = "linux"))]
    fps_target: Option<desktop_target::FrameTarget>,
    #[cfg(any(windows, target_os = "linux"))]
    frame_stats: Option<frametime::FrameStats>,
    #[cfg(any(windows, target_os = "linux"))]
    frame_monitor: Option<frame_capture::FrameMonitor>,
    #[cfg(any(windows, target_os = "linux"))]
    next_context_check: Option<Instant>,
    #[cfg(any(windows, target_os = "linux"))]
    observing_focus: bool,
    show_hud: bool,
    application: std::ffi::CString,
    app_metrics: app_metrics::AppMetricsSampler,
    app_pid: u32,
    #[cfg(target_os = "macos")]
    last_foreground_pid: u32,
    #[cfg(target_os = "macos")]
    metal_fps: Option<MetalFps>,
    estimated_fps: bool,
    context_changed: bool,
    next_maintenance: Option<Instant>,
    present_pending: bool,
    surface_dirty: bool,
    position_dirty: bool,
    #[cfg(windows)]
    last_raise_at: Instant,
    #[cfg(windows)]
    last_work_area: Option<Rect>,
    #[cfg(windows)]
    last_work_area_check: Instant,
}

impl OverlayApp {
    fn new(config: Config, demo_mode: bool) -> Self {
        Self {
            config,
            lines: Vec::new(),
            pixel_buf: Vec::new(),
            renderer: HudRenderer::new(),
            history: MetricHistory::default(),
            history_dirty: false,
            state: None,
            should_exit: false,
            hovered: false,
            screen_fps: None,
            demo_mode,
            fps_wanted: false,
            #[cfg(target_os = "macos")]
            target_display: 0,
            #[cfg(any(windows, target_os = "linux"))]
            foreground: desktop_target::ForegroundTracker::new(),
            #[cfg(any(windows, target_os = "linux"))]
            target_center: None,
            #[cfg(any(windows, target_os = "linux"))]
            fps_target: None,
            #[cfg(any(windows, target_os = "linux"))]
            frame_stats: None,
            #[cfg(any(windows, target_os = "linux"))]
            frame_monitor: None,
            #[cfg(any(windows, target_os = "linux"))]
            next_context_check: None,
            #[cfg(any(windows, target_os = "linux"))]
            observing_focus: false,
            show_hud: demo_mode,
            application: std::ffi::CString::default(),
            app_metrics: app_metrics::AppMetricsSampler::default(),
            app_pid: 0,
            #[cfg(target_os = "macos")]
            last_foreground_pid: 0,
            #[cfg(target_os = "macos")]
            metal_fps: None,
            estimated_fps: false,
            context_changed: true,
            next_maintenance: None,
            present_pending: true,
            surface_dirty: true,
            position_dirty: true,
            #[cfg(windows)]
            last_raise_at: Instant::now(),
            #[cfg(windows)]
            last_work_area: None,
            #[cfg(windows)]
            last_work_area_check: Instant::now(),
        }
    }

    fn is_app_scope_active(&self) -> bool {
        should_apply_app_scope(self.application.as_bytes(), self.config.scope)
    }

    fn reset_scope_state(&mut self) {
        self.app_metrics.reset();
        self.history.clear();
        self.history_dirty = false;
    }

    fn current_opacity(&self) -> u8 {
        effective_opacity(self.config.opacity, self.hovered)
    }

    fn monitor(&self, event_loop: &ActiveEventLoop) -> Option<winit::monitor::MonitorHandle> {
        #[cfg(target_os = "macos")]
        let target_monitor = {
            use winit::platform::macos::MonitorHandleExtMacOS;
            event_loop
                .available_monitors()
                .find(|monitor| monitor.native_id() == self.target_display)
        };
        #[cfg(any(windows, target_os = "linux"))]
        let target_monitor = self.target_center.and_then(|(x, y)| {
            event_loop.available_monitors().find(|monitor| {
                let origin = monitor.position();
                let size = monitor.size();
                let dx = i64::from(x) - i64::from(origin.x);
                let dy = i64::from(y) - i64::from(origin.y);
                (0..i64::from(size.width)).contains(&dx)
                    && (0..i64::from(size.height)).contains(&dy)
            })
        });
        #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
        let target_monitor: Option<winit::monitor::MonitorHandle> = None;
        target_monitor
            .or_else(|| self.state.as_ref()?.window.current_monitor())
            .or_else(|| event_loop.primary_monitor())
            .or_else(|| event_loop.available_monitors().next())
    }

    fn monitor_area_from(monitor: Option<&winit::monitor::MonitorHandle>) -> Rect {
        match monitor {
            Some(monitor) => {
                let position = monitor.position();
                let size = monitor.size();
                ((position.x, position.y), (size.width, size.height))
            }
            None => ((0, 0), (1920, 1080)),
        }
    }

    #[cfg(windows)]
    fn monitor_area(&self, event_loop: &ActiveEventLoop) -> Rect {
        Self::monitor_area_from(self.monitor(event_loop).as_ref())
    }

    #[cfg(windows)]
    fn current_work_area(&self, event_loop: &ActiveEventLoop) -> Option<Rect> {
        let (origin, size) = self.monitor_area(event_loop);
        work_area(origin, size)
    }

    fn update_position_with_monitor(
        &mut self,
        monitor: Option<&winit::monitor::MonitorHandle>,
        win_size: (u32, u32),
        force: bool,
    ) {
        let monitor_area = Self::monitor_area_from(monitor);
        let work_area = work_area(monitor_area.0, monitor_area.1);
        #[cfg(windows)]
        {
            self.last_work_area = work_area;
        }
        let Some(ws) = self.state.as_mut() else {
            return;
        };
        let dpi = ws.window.scale_factor();
        let (area_origin, area_size) =
            placement_area(self.config.position, monitor_area, work_area);

        let target = compute_corner_position(
            self.config.position,
            area_origin,
            area_size,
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

    fn update_position(&mut self, event_loop: &ActiveEventLoop, win_size: (u32, u32), force: bool) {
        let monitor = self.monitor(event_loop);
        self.update_position_with_monitor(monitor.as_ref(), win_size, force);
    }

    fn render_and_present(&mut self, event_loop: &ActiveEventLoop) {
        if !self.show_hud {
            return;
        }
        let Some(scale_factor) = self.state.as_ref().map(|ws| ws.window.scale_factor()) else {
            return;
        };
        let cached_monitor = self.monitor(event_loop);
        let mut display_lines = resolve_display_lines(&self.lines, self.screen_fps, self.demo_mode);
        for line in &mut display_lines {
            match line.metric.as_deref() {
                Some("fps") if self.estimated_fps => line.label = "FPS~".to_owned(),
                Some("displayHz") => {
                    if let Some(rate) = cached_monitor
                        .as_ref()
                        .and_then(|monitor| monitor.refresh_rate_millihertz())
                    {
                        line.value = (f64::from(rate) / 1000.0).round().to_string();
                        line.status = Some(MetricStatus::Good);
                    }
                }
                _ => {}
            }
        }
        #[cfg(any(windows, target_os = "linux"))]
        frametime::apply_lines(&mut display_lines, self.frame_stats.as_ref());
        let scope_app = self.is_app_scope_active();
        if scope_app {
            self.app_metrics.apply(self.app_pid, &mut display_lines);
        }
        if self.config.graphs {
            if self.history_dirty {
                self.history.record(&display_lines);
                self.history_dirty = false;
            }
        } else {
            self.history_dirty = false;
        }
        let visual = HudVisual {
            lines: display_lines,
            size: self.config.size,
            color: self.config.color,
            layout: self.config.layout,
            graphs: self.config.graphs,
            scope_app,
            history_revision: if self.config.graphs {
                self.history.revision()
            } else {
                0
            },
            scale_factor,
        };
        let Some(ws) = self.state.as_mut() else {
            return;
        };
        let previous_size = ws.last_size;
        if ws.visual.as_ref() != Some(&visual) {
            ws.last_size = Some(self.renderer.render_with_options(
                &visual.lines,
                visual.size,
                visual.color,
                visual.layout,
                visual.scale_factor,
                visual.graphs.then_some(&self.history),
                visual.scope_app,
                &mut self.pixel_buf,
            ));
            ws.visual = Some(visual);
            self.surface_dirty = true;
        }
        let Some((width, height)) = ws.last_size else {
            return;
        };
        let size_changed = previous_size != ws.last_size;
        if size_changed {
            let _ = ws
                .window
                .request_inner_size(PhysicalSize::new(width, height));
        }
        if self.position_dirty || size_changed {
            self.update_position_with_monitor(cached_monitor.as_ref(), (width, height), true);
            self.position_dirty = false;
        }

        let opacity = self.current_opacity();
        let Some(ws) = self.state.as_mut() else {
            return;
        };
        if size_changed {
            platform::apply_corner_clipping(&ws.window, (width, height), scale_factor);
        }
        if self.surface_dirty {
            let (Some(nz_w), Some(nz_h)) = (NonZeroU32::new(width), NonZeroU32::new(height)) else {
                return;
            };
            if ws.surface_size != Some((nz_w, nz_h)) && ws.surface.resize(nz_w, nz_h).is_ok() {
                ws.surface_size = Some((nz_w, nz_h));
            }
            if ws.surface_size == Some((nz_w, nz_h)) {
                if let Ok(mut buffer) = ws.surface.buffer_mut() {
                    let copy_len = buffer.len().min(self.pixel_buf.len());
                    buffer[..copy_len].copy_from_slice(&self.pixel_buf[..copy_len]);
                    self.surface_dirty = buffer.present().is_err();
                }
            }
        }

        if !ws.visible {
            ws.window.set_visible(true);
            ws.visible = true;
            platform::apply_window_style(&ws.window, opacity, true);
            platform::apply_corner_clipping(&ws.window, (width, height), scale_factor);
        }
    }

    #[cfg(target_os = "macos")]
    fn refresh_macos_context(&mut self, refresh_window: bool) {
        let previous_display = self.target_display;
        let mut foreground_pid = 0;
        let application = if self.lines.is_empty() {
            c"".as_ptr()
        } else {
            self.application.as_ptr()
        };
        let preferred_fps = self
            .metal_fps
            .filter(|reading| self.fps_wanted && reading.is_fresh());
        let metal_matched_before = if let Some(metal) = preferred_fps {
            let prev_fg = self.last_foreground_pid;
            let descendants = self.app_metrics.cached_descendants(prev_fg);
            metal_fps_matches_tree(metal.pid, prev_fg as libc::pid_t, descendants)
        } else {
            false
        };
        let measure_sc = self.fps_wanted && !metal_matched_before;
        // AppKit lookups run on the overlay event loop's main thread.
        let reading = unsafe {
            ns_window_fps(
                application,
                measure_sc,
                refresh_window,
                preferred_fps.map_or(0, |reading| reading.pid),
                &mut self.target_display,
                &mut foreground_pid,
            )
        };
        let visible = !self.lines.is_empty() && reading != -2;
        let fg_u32 = u32::try_from(foreground_pid).unwrap_or(0);
        self.last_foreground_pid = fg_u32;
        let reported_fps = preferred_fps
            .filter(|metal| {
                let descendants = self.app_metrics.cached_descendants(fg_u32);
                metal_fps_matches_tree(metal.pid, foreground_pid, descendants)
            })
            .map(|metal| metal.fps);
        if measure_sc && reported_fps.is_some() {
            // Ensure SCStream is stopped immediately on the next cycle now that Metal HUD matches.
            self.context_changed = true;
        }
        let captured_fps = u32::try_from(reading).ok();
        let fps = reported_fps.or(captured_fps);
        let estimated_fps = reported_fps.is_none() && captured_fps.is_some();
        let app_pid = if visible
            && self.is_app_scope_active()
            && self.lines.iter().any(app_metrics::is_scoped_line)
        {
            fg_u32
        } else {
            0
        };
        self.app_pid = app_pid;
        let metrics_changed = self.app_metrics.update(app_pid);
        let position_changed = self.target_display != previous_display;
        let became_visible = visible && !self.show_hud;

        self.position_dirty |= refresh_window || position_changed || became_visible;
        let fps_changed = self.screen_fps != fps;
        if self.config.graphs && fps_changed {
            self.history_dirty = true;
        }
        self.present_pending |= fps_changed
            || self.estimated_fps != estimated_fps
            || metrics_changed
            || self.position_dirty;
        self.screen_fps = fps;
        self.estimated_fps = estimated_fps;
        self.set_hud_visible(visible);
        if refresh_window {
            if let Some(ws) = self.state.as_ref().filter(|ws| ws.visible) {
                platform::keep_above_fullscreen(&ws.window);
            }
        }
    }

    #[cfg(any(windows, target_os = "linux"))]
    fn refresh_desktop_context(&mut self, now: Instant, focus_changed: bool) {
        let has_app = !self.application.as_bytes().is_empty();
        let watch_app = !self.lines.is_empty() && (has_app || self.fps_wanted);
        let foreground = watch_app.then(|| self.foreground.foreground()).flatten();
        let selected = foreground
            .as_ref()
            .filter(|app| !has_app || app.id.as_bytes() == self.application.as_bytes());
        let visible = !self.lines.is_empty() && (!has_app || selected.is_some());
        let center = selected.filter(|_| has_app).and_then(|app| app.center);
        if self.target_center != center {
            self.target_center = center;
            self.position_dirty = true;
            self.present_pending = true;
        }

        let app_pid = selected
            .filter(|_| {
                self.is_app_scope_active() && self.lines.iter().any(app_metrics::is_scoped_line)
            })
            .map_or(0, |app| app.target.pid);
        self.app_pid = app_pid;
        self.present_pending |= self.app_metrics.update(app_pid);
        self.set_hud_visible(visible);
        if focus_changed {
            if let Some(ws) = self.state.as_ref().filter(|ws| ws.visible) {
                platform::keep_above_fullscreen(&ws.window);
            }
        }

        let fps_target = selected.filter(|_| self.fps_wanted).map(|app| app.target);
        if self.fps_target != fps_target {
            self.fps_target = fps_target;
            self.screen_fps = None;
            self.estimated_fps = false;
            self.frame_stats = None;
            self.present_pending = true;
            if let Some(monitor) = &self.frame_monitor {
                monitor.set_target(fps_target);
            }
        }
        // Confirm placement while visible. Hidden HUDs sleep unless focus
        // notification registration failed.
        self.next_context_check = (watch_app && (visible || !self.observing_focus))
            .then(|| now + Duration::from_millis(750));
    }

    fn set_hud_visible(&mut self, visible: bool) {
        if visible && !self.show_hud {
            self.position_dirty = true;
            self.present_pending = true;
        }
        self.show_hud = visible;
        if !visible {
            if let Some(ws) = self.state.as_mut().filter(|ws| ws.visible) {
                ws.visible = false;
                ws.window.set_visible(false);
                self.hovered = false;
                self.surface_dirty = true;
            }
        }
    }

    #[cfg(windows)]
    fn follow_work_area(&mut self, event_loop: &ActiveEventLoop, now: Instant) {
        if self.config.position != Position::AboveTaskbar
            || now.duration_since(self.last_work_area_check) < Duration::from_secs(1)
        {
            return;
        }
        self.last_work_area_check = now;
        if self.current_work_area(event_loop) != self.last_work_area {
            self.position_dirty = true;
            self.present_pending = true;
        }
    }

    fn refresh_visible_window(&mut self, now: Instant) {
        let opacity = self.config.opacity;
        if let Some(ws) = self.state.as_ref().filter(|ws| ws.visible) {
            #[cfg(windows)]
            if now.duration_since(self.last_raise_at) >= Duration::from_secs(1) {
                platform::keep_above_fullscreen(&ws.window);
                self.last_raise_at = now;
            }
            let hovered =
                platform::is_cursor_over_window(&ws.window, ws.last_size.unwrap_or((1, 1)));
            if hovered != self.hovered {
                self.hovered = hovered;
                platform::apply_opacity(&ws.window, effective_opacity(opacity, hovered));
            }
        }
        self.next_maintenance = Some(now + Duration::from_millis(250));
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
        let (init_w, init_h) = self.renderer.render_with_graphs(
            &display_lines,
            self.config.size,
            self.config.color,
            self.config.layout,
            1.0,
            self.config.graphs.then_some(&self.history),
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
            // Some XWayland compositors activate new managed windows despite
            // their hints. An unmanaged HUD cannot take the game's focus.
            attrs = attrs
                .with_override_redirect(platform::uses_xwayland())
                .with_x11_window_type(vec![WindowType::Notification, WindowType::Utility]);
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
            visual: None,
            surface_size: None,
        });

        self.present_pending = true;
    }

    fn user_event(&mut self, event_loop: &ActiveEventLoop, event: UserEvent) {
        match event {
            UserEvent::Exit => {
                self.should_exit = true;
                self.state = None;
                event_loop.exit();
            }
            UserEvent::Message(IncomingMessage::Application(target)) => {
                if self.application != target {
                    self.application = target;
                    self.app_pid = 0;
                    self.reset_scope_state();
                    self.show_hud = false;
                    self.context_changed = true;
                    self.present_pending = true;
                }
            }
            UserEvent::ContextChanged => self.context_changed = true,
            UserEvent::Message(IncomingMessage::Config(next_cfg)) => {
                let prev = self.config;
                self.config = next_cfg;
                if prev.scope != self.config.scope {
                    self.reset_scope_state();
                    self.context_changed = true;
                }
                if prev.opacity != self.config.opacity {
                    let opacity = self.current_opacity();
                    if let Some(ws) = self.state.as_ref() {
                        platform::apply_opacity(&ws.window, opacity);
                    }
                }
                if prev != self.config {
                    self.position_dirty |= prev.position != self.config.position;
                    self.present_pending = true;
                }
            }
            UserEvent::Message(IncomingMessage::Frame {
                lines: next_lines,
                #[cfg(target_os = "macos")]
                metal_fps,
            }) => {
                let wants_fps = wants_capture(&next_lines);
                let wanted_fps = std::mem::replace(&mut self.fps_wanted, wants_fps);
                self.context_changed |=
                    self.lines.is_empty() != next_lines.is_empty() || wanted_fps != wants_fps;
                #[cfg(target_os = "macos")]
                {
                    self.context_changed |= self.metal_fps != metal_fps;
                    self.metal_fps = metal_fps;
                }
                self.context_changed |= self.lines.iter().any(app_metrics::is_scoped_line)
                    != next_lines.iter().any(app_metrics::is_scoped_line);
                if self.config.graphs {
                    self.history_dirty = true;
                }
                if self.lines != next_lines {
                    self.lines = next_lines;
                    self.present_pending = true;
                }
            }
            #[cfg(any(windows, target_os = "linux"))]
            UserEvent::CapturedFrames(target, reading) => {
                if self.fps_wanted && self.fps_target == target {
                    let fps = reading.rate.map(|rate| rate.value);
                    let estimated = reading.rate.is_some_and(|rate| rate.estimated);
                    let changed = self.screen_fps != fps
                        || self.estimated_fps != estimated
                        || self.frame_stats.map(frametime::FrameStats::display_key)
                            != reading.stats.map(frametime::FrameStats::display_key);
                    self.history_dirty |= changed && self.config.graphs;
                    self.present_pending |= changed;
                    self.screen_fps = fps;
                    self.estimated_fps = estimated;
                    self.frame_stats = reading.stats;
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
                self.position_dirty |= matches!(event, WindowEvent::ScaleFactorChanged { .. });
                self.surface_dirty = true;
                self.present_pending = true;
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
        let now = Instant::now();
        let maintenance_due = self
            .next_maintenance
            .is_some_and(|deadline| now >= deadline);
        #[cfg(target_os = "macos")]
        if !self.demo_mode && (self.context_changed || maintenance_due) {
            let refresh_window = std::mem::take(&mut self.context_changed);
            self.refresh_macos_context(refresh_window);
        }
        #[cfg(any(windows, target_os = "linux"))]
        if !self.demo_mode {
            let focus_changed = std::mem::take(&mut self.context_changed);
            if focus_changed || self.next_context_check.is_some_and(|check| now >= check) {
                self.refresh_desktop_context(now, focus_changed);
            }
        }
        if self.show_hud && (self.present_pending || (self.surface_dirty && maintenance_due)) {
            self.present_pending = false;
            self.render_and_present(event_loop);
        }
        if self.state.as_ref().is_some_and(|ws| ws.visible) {
            if maintenance_due || self.next_maintenance.is_none() {
                self.refresh_visible_window(now);
                #[cfg(windows)]
                self.follow_work_area(event_loop, now);
            }
        } else {
            self.next_maintenance = None;
        }
        let deadline = self.next_maintenance;
        #[cfg(any(windows, target_os = "linux"))]
        let deadline = deadline.into_iter().chain(self.next_context_check).min();
        event_loop.set_control_flow(deadline.map_or(ControlFlow::Wait, ControlFlow::WaitUntil));
    }
}

fn spawn_stdin_reader(send: impl Fn(Option<IncomingMessage>) -> bool + Send + 'static) {
    thread::spawn(move || {
        let stdin = io::stdin();
        for line in stdin.lock().lines().map_while(Result::ok) {
            if let Some(message) = parse_message(&line) {
                if !send(Some(message)) {
                    return;
                }
            }
        }
        send(None);
    });
}

const OVERLAY_FPS_TICK_INTERVAL: Duration = Duration::from_millis(200);

fn spawn_demo_feeder(send: impl Fn(IncomingMessage) -> bool + Send + 'static) {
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

            if !send(IncomingMessage::Frame {
                lines,
                #[cfg(target_os = "macos")]
                metal_fps: None,
            }) {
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

#[cfg(target_os = "macos")]
extern "C" fn overlay_context_changed(context: *const std::ffi::c_void) {
    // The observer is removed on the main queue before this proxy goes away.
    let proxy = unsafe { &*context.cast::<EventLoopProxy<UserEvent>>() };
    let _ = proxy.send_event(UserEvent::ContextChanged);
}

#[cfg(target_os = "linux")]
fn linux_wayland_session() -> Option<wayland::Session> {
    wayland::session_available()
        .then(wayland::Session::connect)
        .and_then(Result::ok)
        .filter(|session| session.application_targeting() || std::env::var_os("DISPLAY").is_none())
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
    #[cfg(target_os = "linux")]
    if std::env::args().nth(1).as_deref() == Some("--capabilities") {
        let native = linux_wayland_session();
        let x11 = std::env::var_os("DISPLAY").is_some();
        let capabilities = serde_json::json!({
            "supported": x11 || native.is_some(),
            "nativeWayland": native.is_some(),
            "applicationTargeting": native.as_ref().map_or(x11, wayland::Session::application_targeting),
        });
        let _ = serde_json::to_writer(io::stdout().lock(), &capabilities);
        return;
    }
    #[cfg(any(windows, target_os = "linux"))]
    if std::env::args().nth(1).as_deref() == Some("--list-apps") {
        #[cfg(target_os = "linux")]
        let apps = linux_wayland_session()
            .map_or_else(desktop_target::list_apps, |session| session.list_apps());
        #[cfg(windows)]
        let apps = desktop_target::list_apps();
        let _ = serde_json::to_writer(io::stdout().lock(), &apps);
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

    #[cfg(target_os = "linux")]
    if let Some(session) = linux_wayland_session() {
        if let Err(error) = session.run(initial_config, demo_mode) {
            eprintln!("Performance Monitor Wayland session: {error}");
            std::process::exit(1);
        }
        return;
    }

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

    let proxy = event_loop.create_proxy();
    let mut app = OverlayApp::new(initial_config, demo_mode);
    #[cfg(target_os = "macos")]
    let observers = (!demo_mode).then(|| unsafe {
        ns_overlay_observe(overlay_context_changed, std::ptr::from_ref(&proxy).cast())
    });
    #[cfg(any(windows, target_os = "linux"))]
    let focus_observer = (!demo_mode)
        .then(|| desktop_target::watch_focus(proxy.clone()))
        .flatten();
    #[cfg(any(windows, target_os = "linux"))]
    {
        app.observing_focus = focus_observer.is_some();
    }
    if demo_mode {
        spawn_demo_feeder(move |message| proxy.send_event(UserEvent::Message(message)).is_ok());
    } else {
        let stdin_proxy = proxy.clone();
        spawn_stdin_reader(move |message| {
            stdin_proxy
                .send_event(message.map_or(UserEvent::Exit, UserEvent::Message))
                .is_ok()
        });
        #[cfg(any(windows, target_os = "linux"))]
        {
            app.frame_monitor = Some(frame_capture::FrameMonitor::new(move |target, reading| {
                proxy
                    .send_event(UserEvent::CapturedFrames(target, reading))
                    .is_ok()
            }));
        }
    }

    let _ = event_loop.run_app(&mut app);
    #[cfg(target_os = "macos")]
    if let Some(observers) = observers {
        // The native notifications and their removal are serialized on this thread.
        unsafe { ns_overlay_unobserve(observers) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_full_config_message() {
        let raw = r#"{"type":"config","position":"bottom-right","size":"Large","color":"cyan","layout":"horizontal","opacity":90,"graphs":true,"metricScope":"app"}"#;
        let parsed = parse_message(raw).expect("expected valid config message");
        assert_eq!(
            parsed,
            IncomingMessage::Config(Config {
                position: Position::BottomRight,
                size: HudSize::Large,
                color: HudColor::Cyan,
                layout: HudLayout::Horizontal,
                opacity: 90,
                graphs: true,
                scope: MetricScope::App,
            })
        );
    }

    #[test]
    fn config_defaults_clamp_and_ignore_unknown_fields() {
        let raw = r#"{"type":"config","position":"unknown-corner","color":"orange","opacity":5,"metricScope":"invalid","extra":"ignored"}"#;
        let parsed = parse_message(raw).expect("expected valid config with defaults");
        assert_eq!(
            parsed,
            IncomingMessage::Config(Config {
                position: Position::TopLeft,
                size: HudSize::Standard,
                color: HudColor::Orange,
                layout: HudLayout::Vertical,
                opacity: 30,
                graphs: false,
                scope: MetricScope::System,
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
            IncomingMessage::Frame {
                lines: vec![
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
                ],
                #[cfg(target_os = "macos")]
                metal_fps: None,
            }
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

    #[cfg(target_os = "macos")]
    #[test]
    fn metal_fps_metadata_is_optional_validated_and_expires() {
        let frame = parse_message(
            r#"{"type":"frame","lines":[],"metalFps":{"pid":42,"value":143.7,"at":8000}}"#,
        );
        let Some(IncomingMessage::Frame {
            metal_fps: Some(reading),
            ..
        }) = frame
        else {
            panic!("expected valid Metal FPS metadata");
        };
        assert_eq!((reading.pid, reading.fps), (42, 144));
        assert!(reading.is_fresh_at(8000));
        assert!(reading.is_fresh_at(11000));
        assert!(!reading.is_fresh_at(11001));
        assert!(!reading.is_fresh_at(7899));
        assert!(matches!(
            parse_message(
                r#"{"type":"frame","lines":[],"metalFps":{"pid":-42,"value":144,"at":8000}}"#
            ),
            Some(IncomingMessage::Frame {
                metal_fps: None,
                ..
            }),
        ));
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
        assert!(!wants_screen_fps(&[]));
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
    fn parses_the_above_taskbar_preset() {
        assert_eq!(
            Position::parse(" Above-Taskbar "),
            Some(Position::AboveTaskbar)
        );
        let parsed = parse_message(r#"{"type":"config","position":"above-taskbar"}"#).unwrap();
        assert_eq!(
            parsed,
            IncomingMessage::Config(Config {
                position: Position::AboveTaskbar,
                ..Config::default()
            })
        );
    }

    #[test]
    fn above_taskbar_uses_the_work_area_only_when_one_is_known() {
        let monitor: Rect = ((0, 0), (1920, 1080));
        let work: Rect = ((0, 0), (1920, 1040));
        assert_eq!(
            placement_area(Position::AboveTaskbar, monitor, Some(work)),
            work
        );
        assert_eq!(
            placement_area(Position::AboveTaskbar, monitor, None),
            monitor
        );
        for position in [
            Position::TopLeft,
            Position::TopRight,
            Position::BottomLeft,
            Position::BottomRight,
        ] {
            assert_eq!(placement_area(position, monitor, Some(work)), monitor);
        }
    }

    #[test]
    fn above_taskbar_sits_above_a_bottom_taskbar_and_beside_a_side_taskbar() {
        let size = (300, 200);
        let (origin, area) = ((0, 0), (1920, 1040));
        let above = compute_corner_position(Position::AboveTaskbar, origin, area, size, 1.0, false);
        assert_eq!(above, (1920 - 300 - 16, 1040 - 200 - 16));

        let beside = compute_corner_position(
            Position::AboveTaskbar,
            (60, 0),
            (1860, 1080),
            size,
            1.0,
            false,
        );
        assert_eq!(beside, (60 + 1860 - 300 - 16, 1080 - 200 - 16));
    }

    #[test]
    fn above_taskbar_follows_a_secondary_monitor_with_negative_origin_and_high_dpi() {
        let size = (600, 400);
        let target = compute_corner_position(
            Position::AboveTaskbar,
            (-3840, -200),
            (3840, 2080),
            size,
            2.0,
            false,
        );
        assert_eq!(target, (-3840 + 3840 - 600 - 32, -200 + 2080 - 400 - 32));
        assert!(target.0 >= -3840 && target.1 >= -200);
    }

    #[test]
    fn above_taskbar_never_leaves_a_work_area_smaller_than_the_window() {
        let target = compute_corner_position(
            Position::AboveTaskbar,
            (100, 100),
            (200, 100),
            (300, 200),
            1.0,
            false,
        );
        assert_eq!(target, (100, 100));
    }

    #[test]
    fn rectangles_need_a_positive_extent() {
        assert_eq!(
            rect_from_edges(0, 0, 1920, 1040),
            Some(((0, 0), (1920, 1040)))
        );
        assert_eq!(
            rect_from_edges(-1920, 24, 0, 1080),
            Some(((-1920, 24), (1920, 1056)))
        );
        assert_eq!(rect_from_edges(10, 10, 10, 50), None);
        assert_eq!(rect_from_edges(10, 50, 30, 20), None);
        assert_eq!(
            rect_from_edges(i32::MIN, 0, i32::MAX, 1),
            Some(((i32::MIN, 0), (u32::MAX, 1)))
        );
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
                    graphs: false,
                    scope: MetricScope::System,
                },
                demo: true,
            }
        );
        assert_eq!(parse_cli_args(["--probe-fps"]), CliAction::ProbeFps);
        assert_eq!(parse_cli_args(["--help"]), CliAction::Help);
    }

    #[test]
    fn app_scope_gating_requires_both_application_and_app_scope() {
        assert!(!should_apply_app_scope(b"", MetricScope::System));
        assert!(!should_apply_app_scope(b"", MetricScope::App));
        assert!(!should_apply_app_scope(b"com.example.game", MetricScope::System));
        assert!(should_apply_app_scope(b"com.example.game", MetricScope::App));
    }

    #[test]
    fn metal_fps_matches_foreground_and_descendant_pids() {
        let descendants = [100, 200, 300];
        assert!(metal_fps_matches_tree(100, 100, &descendants));
        assert!(metal_fps_matches_tree(200, 100, &descendants));
        assert!(metal_fps_matches_tree(300, 100, &descendants));
        assert!(!metal_fps_matches_tree(999, 100, &descendants));
        assert!(!metal_fps_matches_tree(0, 100, &descendants));
        assert!(!metal_fps_matches_tree(-1, 100, &descendants));
        assert!(!metal_fps_matches_tree(200, 0, &descendants));
    }

    #[test]
    fn reset_scope_state_clears_history_and_history_dirty_stays_false_without_graphs() {
        let mut app = OverlayApp::new(Config::default(), false);
        app.history.record(&[MetricLine {
            metric: Some("cpu".to_string()),
            label: "CPU".to_string(),
            value: "55".to_string(),
            unit: "%".to_string(),
            status: Some(MetricStatus::Good),
        }]);
        assert!(app.history.samples(Some("cpu"), "CPU").is_some());

        app.reset_scope_state();
        assert!(app.history.samples(Some("cpu"), "CPU").is_none());
        assert!(!app.history_dirty);
        assert!(!app.config.graphs);

        let lines = vec![MetricLine {
            metric: Some("cpu".to_string()),
            label: "CPU".to_string(),
            value: "55".to_string(),
            unit: "%".to_string(),
            status: Some(MetricStatus::Good),
        }];
        let wants_fps = wants_capture(&lines);
        assert!(!wants_fps);
        // Simulate receiving a frame with graphs == false.
        app.lines = lines.clone();
        app.present_pending = false;
        app.history_dirty = false;
        if app.config.graphs {
            app.history_dirty = true;
        }
        if app.lines != lines {
            app.lines = lines;
            app.present_pending = true;
        }
        assert!(!app.history_dirty);
        assert!(!app.present_pending);
    }
}
